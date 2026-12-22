// Copyright (c) my-ego contributors.
// Milestone-1 content_shell IPC + CDP host implementation.

#include "ego_native/ego_shell_host.h"

#include <algorithm>
#include <cmath>
#include <iterator>
#include <limits>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>

#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/process/process_handle.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "crypto/hash.h"
#include "crypto/secure_util.h"
#include "ego_native/ipc_protocol.h"
#include "ui/accessibility/ax_enum_util.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/accessibility/ax_mode.h"
#include "ui/accessibility/ax_node_data.h"
#include "ui/accessibility/ax_tree_id.h"
#include "ui/accessibility/ax_tree_update.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/geometry/vector2d_f.h"
#include "url/gurl.h"

namespace ego_native {

ShellWindowOps::ShellWindowOps() = default;
ShellWindowOps::ShellWindowOps(const ShellWindowOps&) = default;
ShellWindowOps& ShellWindowOps::operator=(const ShellWindowOps&) = default;
ShellWindowOps::ShellWindowOps(ShellWindowOps&&) = default;
ShellWindowOps& ShellWindowOps::operator=(ShellWindowOps&&) = default;
ShellWindowOps::~ShellWindowOps() = default;

namespace {

EgoShellHost* g_shell_host = nullptr;

base::DictValue BuildTabDescriptor(content::WebContents* web_contents,
                                   const std::string& target_id,
                                   bool active,
                                   int index) {
  base::DictValue item;
  item.Set("targetId", target_id);
  const GURL& url = web_contents->GetLastCommittedURL().is_valid() &&
                            !web_contents->GetLastCommittedURL().is_empty()
                        ? web_contents->GetLastCommittedURL()
                        : web_contents->GetVisibleURL();
  item.Set("url", url.is_valid() ? url.spec() : "about:blank");
  item.Set("title", base::UTF16ToUTF8(web_contents->GetTitle()));
  item.Set("active", active);
  item.Set("index", index);
  if (content::RenderFrameHost* opener_rfh = web_contents->GetOpener()) {
    if (content::WebContents* opener_wc =
            content::WebContents::FromRenderFrameHost(opener_rfh)) {
      const std::string opener_id =
          EgoCdpBridge::TargetIdForWebContents(opener_wc);
      if (!opener_id.empty()) {
        item.Set("openerId", opener_id);
      }
    }
  }
  return item;
}

bool IsFileUrl(std::string_view raw_url) {
  std::string url =
      base::ToLowerASCII(base::TrimWhitespaceASCII(raw_url, base::TRIM_ALL));
  return url.starts_with("file:") || url.starts_with("view-source:file:");
}

bool IsGuardedRestrictedUrl(std::string_view raw_url) {
  std::string url =
      base::ToLowerASCII(base::TrimWhitespaceASCII(raw_url, base::TRIM_ALL));
  if (url.empty()) {
    return false;
  }
  return url.starts_with("chrome:") || url.starts_with("edge:") ||
         url.starts_with("file:") || url.starts_with("devtools:") ||
         url.starts_with("chrome-untrusted:") ||
         url.starts_with("view-source:chrome:") ||
         url.starts_with("view-source:edge:") ||
         url.starts_with("view-source:file:");
}

bool IsHumanControlReason(std::string_view reason) {
  return reason.starts_with("human_") || reason.starts_with("manual_takeover");
}

// Default sensitive-domain rules matching `runtime/dashboard-ui.mjs`.
std::vector<std::string> DefaultSensitiveDomains() {
  return {
      "bank",
      "banking",
      "paypal.com",
      "stripe.com",
      "checkout",
      "payment",
      "password",
      "1password.com",
      "bitwarden.com",
      "accounts.google.com",
      "login.live.com",
      "wallet",
  };
}

// Extracts a lowercased ASCII hostname from an HTTP(S)/generic URL without
// relying on Chromium GURL::host() vs GetHost() API variations.
std::string ExtractLowerAsciiHostname(std::string_view raw_url) {
  std::string trimmed =
      base::ToLowerASCII(base::TrimWhitespaceASCII(raw_url, base::TRIM_ALL));
  const size_t scheme_sep = trimmed.find("://");
  if (scheme_sep == std::string::npos) {
    return std::string();
  }
  size_t host_start = scheme_sep + 3u;
  size_t authority_end = trimmed.find_first_of("/?#", host_start);
  std::string_view authority =
      authority_end == std::string_view::npos
          ? std::string_view(trimmed).substr(host_start)
          : std::string_view(trimmed).substr(host_start,
                                             authority_end - host_start);
  const size_t at_pos = authority.rfind('@');
  if (at_pos != std::string_view::npos) {
    authority = authority.substr(at_pos + 1u);
  }
  if (authority.empty()) {
    return std::string();
  }
  if (authority.front() == '[') {
    const size_t close_bracket = authority.find(']');
    if (close_bracket == std::string_view::npos) {
      return std::string();
    }
    return std::string(authority.substr(0, close_bracket + 1u));
  }
  const size_t colon_pos = authority.find(':');
  if (colon_pos != std::string_view::npos) {
    authority = authority.substr(0, colon_pos);
  }
  return std::string(authority);
}

// Strictly validates and normalizes a `sensitiveDomains` list.
// Returns false if any element is not a string.
bool NormalizeSensitiveDomainsList(const base::ListValue& list,
                                   std::vector<std::string>* out) {
  if (!out) {
    return false;
  }
  std::vector<std::string> normalized;
  std::unordered_set<std::string> seen;
  normalized.reserve(list.size());
  for (const base::Value& item : list) {
    if (!item.is_string()) {
      return false;
    }
    std::string cleaned = base::ToLowerASCII(
        base::TrimWhitespaceASCII(item.GetString(), base::TRIM_ALL));
    if (cleaned.empty() || !seen.insert(cleaned).second) {
      continue;
    }
    normalized.push_back(std::move(cleaned));
  }
  *out = std::move(normalized);
  return true;
}

bool IsSensitiveDomainMatch(std::string_view text_or_url,
                            const std::vector<std::string>& patterns,
                            std::string* out_match) {
  if (patterns.empty()) {
    return false;
  }
  std::string_view trimmed =
      base::TrimWhitespaceASCII(text_or_url, base::TRIM_ALL);
  if (trimmed.empty()) {
    return false;
  }
  const std::string lower = base::ToLowerASCII(trimmed);
  const std::string hostname = ExtractLowerAsciiHostname(trimmed);
  for (const std::string& pattern : patterns) {
    if (pattern.empty()) {
      continue;
    }
    bool matched = false;
    if (pattern.find('.') != std::string::npos) {
      if (!hostname.empty() &&
          (hostname == pattern ||
           (hostname.size() > pattern.size() &&
            hostname.ends_with(pattern) &&
            hostname[hostname.size() - pattern.size() - 1u] == '.'))) {
        matched = true;
      } else if (lower.find(pattern) != std::string::npos) {
        matched = true;
      }
    } else if (lower.find(pattern) != std::string::npos) {
      matched = true;
    }
    if (matched) {
      if (out_match) {
        *out_match = pattern;
      }
      return true;
    }
  }
  return false;
}

base::ListValue BuildCapabilitiesList(bool supports_ephemeral) {
  base::ListValue caps;
  caps.Append(ipc::kCapPauseAllV1);
  caps.Append(ipc::kCapPauseEventsV1);
  caps.Append(ipc::kCapPolicyHydrationV1);
  caps.Append(ipc::kCapNativeAutoGuardV1);
  caps.Append(ipc::kCapHostPolicyStateV1);
  if (supports_ephemeral) {
    caps.Append(ipc::kCapTaskIsolationV1);
  }
  return caps;
}

void StripSensitiveHeaders(base::DictValue* headers) {
  if (!headers) {
    return;
  }
  std::vector<std::string> to_remove;
  for (const auto [key, val] : *headers) {
    (void)val;
    if (base::EqualsCaseInsensitiveASCII(key, "cookie") ||
        base::EqualsCaseInsensitiveASCII(key, "set-cookie") ||
        base::EqualsCaseInsensitiveASCII(key, "authorization") ||
        base::EqualsCaseInsensitiveASCII(key, "proxy-authorization")) {
      to_remove.push_back(key);
    }
  }
  for (const std::string& key : to_remove) {
    headers->Remove(key);
  }
}

std::string MakeInflightKey(std::string_view target_id,
                            std::string_view request_id) {
  std::string key;
  key.reserve(target_id.size() + 1u + request_id.size());
  key.append(target_id);
  key.push_back('\0');
  key.append(request_id);
  return key;
}

bool MatchesGlobPattern(std::string_view text, std::string_view pattern) {
  if (pattern.empty()) {
    return true;
  }
  if (pattern.find('*') == std::string_view::npos &&
      pattern.find('?') == std::string_view::npos) {
    return text.find(pattern) != std::string_view::npos;
  }
  size_t ti = 0;
  size_t pi = 0;
  size_t star_pi = std::string_view::npos;
  size_t star_ti = 0;
  while (ti < text.size()) {
    if (pi < pattern.size() && (pattern[pi] == '?' || pattern[pi] == text[ti])) {
      ++ti;
      ++pi;
    } else if (pi < pattern.size() && pattern[pi] == '*') {
      star_pi = pi++;
      star_ti = ti;
    } else if (star_pi != std::string_view::npos) {
      pi = star_pi + 1;
      ti = ++star_ti;
    } else {
      return false;
    }
  }
  while (pi < pattern.size() && pattern[pi] == '*') {
    ++pi;
  }
  return pi == pattern.size();
}

std::vector<std::string> SplitSnapshotLines(std::string_view text) {
  std::vector<std::string> lines;
  size_t start = 0;
  while (start <= text.size()) {
    size_t nl = text.find('\n', start);
    if (nl == std::string_view::npos) {
      if (start < text.size()) {
        lines.emplace_back(text.substr(start));
      }
      break;
    }
    lines.emplace_back(text.substr(start, nl - start));
    start = nl + 1;
    if (start == text.size()) {
      break;
    }
  }
  return lines;
}

size_t CountSnapshotLines(std::string_view text) {
  if (text.empty()) {
    return 0;
  }
  size_t count = 0;
  size_t start = 0;
  while (start < text.size()) {
    size_t nl = text.find('\n', start);
    ++count;
    if (nl == std::string_view::npos) {
      break;
    }
    start = nl + 1;
  }
  return count;
}

// Quote-aware extractor of numeric ref IDs from `[ref=N]` or `[ref=N, ...]`
// metadata markers outside double-quoted strings on added (`+ `) diff lines.
void ExtractRefIdsFromLineQuoteAware(std::string_view line,
                                     std::unordered_set<int>* ids) {
  static constexpr std::string_view kRefPrefix = "[ref=";
  bool quoted = false;
  bool escaped = false;
  for (size_t i = 0; i < line.size(); ++i) {
    const char ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && ch == '\\') {
      escaped = true;
      continue;
    }
    if (ch == '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted &&
        line.substr(i).starts_with(kRefPrefix) &&
        (i == 0 || line[i - 1] == ' ' || line[i - 1] == '\t')) {
      size_t pos = i + kRefPrefix.size();
      int rid = 0;
      bool valid = false;
      while (pos < line.size() && line[pos] >= '0' && line[pos] <= '9') {
        if (rid > (std::numeric_limits<int>::max() - 9) / 10) {
          valid = false;
          break;
        }
        rid = rid * 10 + (line[pos] - '0');
        valid = true;
        ++pos;
      }
      if (valid && pos < line.size() &&
          (line[pos] == ']' || line[pos] == ',')) {
        ids->insert(rid);
      }
      if (pos > i) {
        i = pos - 1u;
      }
    }
  }
}

std::unordered_set<int> ExtractAddedRefIds(
    const std::vector<std::string>& changed_lines) {
  std::unordered_set<int> ids;
  for (const std::string& line : changed_lines) {
    if (line.size() > 2u && line[0] == '+' && line[1] == ' ') {
      ExtractRefIdsFromLineQuoteAware(std::string_view(line).substr(2u), &ids);
    }
  }
  return ids;
}

size_t EstimateStringVectorBytes(const std::vector<std::string>& lines) {
  size_t bytes = lines.capacity() * sizeof(std::string);
  for (const std::string& line : lines) {
    bytes += line.size();
  }
  return bytes;
}

std::string ComputeFramesFingerprint(std::vector<std::string> frame_parts) {
  std::sort(frame_parts.begin(), frame_parts.end());
  uint64_t hash = 14695981039346656037ULL;
  constexpr uint64_t kPrime = 1099511628211ULL;
  for (const std::string& part : frame_parts) {
    for (unsigned char ch : part) {
      hash ^= ch;
      hash *= kPrime;
    }
    hash ^= 0xFFu;
    hash *= kPrime;
  }
  return base::NumberToString(static_cast<unsigned long long>(hash));
}

// Filters `refs` to entries whose `refId` is present in `keep_ids`.
base::ListValue FilterRefsByIds(base::ListValue refs,
                                const std::unordered_set<int>& keep_ids) {
  base::ListValue filtered;
  for (base::Value& item : refs) {
    const base::DictValue* dict = item.GetIfDict();
    std::optional<int> rid = dict ? dict->FindInt("refId") : std::nullopt;
    if (rid.has_value() && keep_ids.contains(*rid)) {
      filtered.Append(std::move(item));
    }
  }
  return filtered;
}

bool ComputeLineDiff(const std::vector<std::string>& old_lines,
                     const std::vector<std::string>& new_lines,
                     std::vector<std::string>* out_changed_lines,
                     int* out_added_count,
                     int* out_removed_count) {
  out_changed_lines->clear();
  *out_added_count = 0;
  *out_removed_count = 0;

  const size_t old_size = old_lines.size();
  const size_t new_size = new_lines.size();
  size_t prefix = 0;
  while (prefix < old_size && prefix < new_size &&
         old_lines[prefix] == new_lines[prefix]) {
    ++prefix;
  }
  size_t suffix = 0;
  while (prefix + suffix < old_size && prefix + suffix < new_size &&
         old_lines[old_size - 1 - suffix] == new_lines[new_size - 1 - suffix]) {
    ++suffix;
  }

  const size_t n = old_size - prefix - suffix;
  const size_t m = new_size - prefix - suffix;
  if (n == 0 && m == 0) {
    return true;
  }
  if (n == 0) {
    for (size_t j = 0; j < m; ++j) {
      out_changed_lines->push_back("+ " + new_lines[prefix + j]);
      ++(*out_added_count);
    }
    return true;
  }
  if (m == 0) {
    for (size_t i = 0; i < n; ++i) {
      out_changed_lines->push_back("- " + old_lines[prefix + i]);
      ++(*out_removed_count);
    }
    return true;
  }

  constexpr size_t kMaxDpCells = 2u * 1000u * 1000u;
  if (n * m > kMaxDpCells) {
    return false;
  }

  const size_t cols = m + 1;
  std::vector<uint32_t> dp((n + 1) * cols, 0);
  for (size_t i = n; i-- > 0;) {
    for (size_t j = m; j-- > 0;) {
      if (old_lines[prefix + i] == new_lines[prefix + j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
      } else {
        dp[i * cols + j] =
            std::max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
      }
    }
  }

  size_t i = 0;
  size_t j = 0;
  while (i < n && j < m) {
    if (old_lines[prefix + i] == new_lines[prefix + j]) {
      ++i;
      ++j;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      out_changed_lines->push_back("- " + old_lines[prefix + i]);
      ++(*out_removed_count);
      ++i;
    } else {
      out_changed_lines->push_back("+ " + new_lines[prefix + j]);
      ++(*out_added_count);
      ++j;
    }
  }
  while (i < n) {
    out_changed_lines->push_back("- " + old_lines[prefix + i]);
    ++(*out_removed_count);
    ++i;
  }
  while (j < m) {
    out_changed_lines->push_back("+ " + new_lines[prefix + j]);
    ++(*out_added_count);
    ++j;
  }
  return true;
}

size_t EstimateDictBytes(const base::DictValue& dict) {
  size_t bytes = 0;
  for (const auto [key, val] : dict) {
    bytes += key.size();
    if (const std::string* s = val.GetIfString()) {
      bytes += s->size();
    } else {
      bytes += 8;
    }
  }
  return bytes;
}

bool IsInteractiveOrFrameRole(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kButton:
    case ax::mojom::Role::kLink:
    case ax::mojom::Role::kTextField:
    case ax::mojom::Role::kTextFieldWithComboBox:
    case ax::mojom::Role::kSearchBox:
    case ax::mojom::Role::kCheckBox:
    case ax::mojom::Role::kRadioButton:
    case ax::mojom::Role::kComboBoxGrouping:
    case ax::mojom::Role::kComboBoxMenuButton:
    case ax::mojom::Role::kComboBoxSelect:
    case ax::mojom::Role::kListBoxOption:
    case ax::mojom::Role::kMenuItem:
    case ax::mojom::Role::kMenuItemCheckBox:
    case ax::mojom::Role::kMenuItemRadio:
    case ax::mojom::Role::kSlider:
    case ax::mojom::Role::kSpinButton:
    case ax::mojom::Role::kSwitch:
    case ax::mojom::Role::kTab:
    case ax::mojom::Role::kTreeItem:
    case ax::mojom::Role::kIframe:
    case ax::mojom::Role::kIframePresentational:
      return true;
    default:
      return false;
  }
}

void AppendEscapedQuotedString(std::string* out, std::string_view text) {
  out->push_back('"');
  for (char ch : text) {
    if (ch == '"' || ch == '\\') {
      out->push_back('\\');
      out->push_back(ch);
    } else if (ch == '\n' || ch == '\r') {
      out->push_back(' ');
    } else {
      out->push_back(ch);
    }
  }
  out->push_back('"');
}

void AppendEscapedName(std::string* out, std::string_view name) {
  out->push_back(' ');
  AppendEscapedQuotedString(out, name);
}

const char* RoleToSnapshotName(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kRootWebArea:
      return "root";
    case ax::mojom::Role::kStaticText:
      return "text";
    default: {
      const char* s = ui::ToString(role);
      return s ? s : "unknown";
    }
  }
}

const char* DisplayRoleName(ax::mojom::Role role,
                            const char* role_str,
                            bool emit_ref) {
  // Keep ref.role and role: locators aligned with CDP's actual role string;
  // only display the shorter alias for non-ref sectionWithoutName nodes.
  if (role == ax::mojom::Role::kSectionWithoutName && !emit_ref) {
    return "section";
  }
  return role_str;
}

bool IsValidHrefLocator(std::string_view href) {
  if (href.empty() || href.find(">>") != std::string_view::npos) {
    return false;
  }
  for (char ch : href) {
    const unsigned char uc = static_cast<unsigned char>(ch);
    if (ch == ']' || uc < 0x20u) {
      return false;
    }
  }
  return true;
}

bool IsValidRoleLocatorName(std::string_view name) {
  if (name.empty()) {
    return false;
  }
  for (char ch : name) {
    const unsigned char uc = static_cast<unsigned char>(ch);
    if (ch == '"' || ch == '\\' || ch == ']' || uc < 0x20u) {
      return false;
    }
  }
  return true;
}

size_t LeadingIgnorableWidth(std::string_view s) {
  if (s.empty()) {
    return 0;
  }
  const unsigned char c = static_cast<unsigned char>(s[0]);
  if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' ||
      c == '\v') {
    return 1;
  }
  if (c == 0xC2u && s.size() >= 2 &&
      static_cast<unsigned char>(s[1]) == 0xA0u) {
    return 2;
  }
  if (c == 0xE2u && s.size() >= 3 &&
      static_cast<unsigned char>(s[1]) == 0x80u &&
      static_cast<unsigned char>(s[2]) >= 0x8Bu &&
      static_cast<unsigned char>(s[2]) <= 0x8Du) {
    return 3;
  }
  if (c == 0xEFu && s.size() >= 3 &&
      static_cast<unsigned char>(s[1]) == 0xBBu &&
      static_cast<unsigned char>(s[2]) == 0xBFu) {
    return 3;
  }
  return 0;
}

size_t TrailingIgnorableWidth(std::string_view s) {
  const size_t len = s.size();
  if (len == 0) {
    return 0;
  }
  const unsigned char last = static_cast<unsigned char>(s[len - 1]);
  if (last == ' ' || last == '\t' || last == '\n' || last == '\r' ||
      last == '\f' || last == '\v') {
    return 1;
  }
  if (len >= 2 && static_cast<unsigned char>(s[len - 2]) == 0xC2u &&
      last == 0xA0u) {
    return 2;
  }
  if (len >= 3 && static_cast<unsigned char>(s[len - 3]) == 0xE2u &&
      static_cast<unsigned char>(s[len - 2]) == 0x80u &&
      last >= 0x8Bu && last <= 0x8Du) {
    return 3;
  }
  if (len >= 3 && static_cast<unsigned char>(s[len - 3]) == 0xEFu &&
      static_cast<unsigned char>(s[len - 2]) == 0xBBu && last == 0xBFu) {
    return 3;
  }
  return 0;
}

std::string_view TrimSnapshotWhitespace(std::string_view s) {
  while (size_t w = LeadingIgnorableWidth(s)) {
    s.remove_prefix(w);
  }
  while (size_t w = TrailingIgnorableWidth(s)) {
    s.remove_suffix(w);
  }
  return s;
}

bool IsBlankSnapshotText(std::string_view s) {
  return TrimSnapshotWhitespace(s).empty();
}

void AppendTruncatedEscapedAttr(std::string* out,
                                std::string_view prefix,
                                std::string_view raw,
                                size_t max_bytes) {
  if (raw.size() <= max_bytes) {
    out->append(prefix);
    AppendEscapedQuotedString(out, raw);
    return;
  }
  size_t cut = max_bytes;
  while (cut > 0 &&
         (static_cast<unsigned char>(raw[cut]) & 0xC0u) == 0x80u) {
    --cut;
  }
  out->append(prefix);
  std::string truncated(raw.substr(0, cut));
  truncated.append("...");
  AppendEscapedQuotedString(out, truncated);
}

bool IsSensitiveAutocomplete(std::string_view raw_autocomplete) {
  size_t pos = 0;
  while (pos < raw_autocomplete.size()) {
    while (pos < raw_autocomplete.size() &&
           base::IsAsciiWhitespace(raw_autocomplete[pos])) {
      ++pos;
    }
    size_t end = pos;
    while (end < raw_autocomplete.size() &&
           !base::IsAsciiWhitespace(raw_autocomplete[end])) {
      ++end;
    }
    if (end > pos) {
      std::string token =
          base::ToLowerASCII(raw_autocomplete.substr(pos, end - pos));
      if (token == "current-password" || token == "new-password" ||
          token == "one-time-code" || token == "cc-csc" ||
          token == "cc-number") {
        return true;
      }
    }
    pos = end;
  }
  return false;
}

bool IsProtectedOrSecretNode(const ui::AXNodeData& node) {
  if (node.HasState(ax::mojom::State::kProtected) || node.IsPasswordField()) {
    return true;
  }
  if (node.HasStringAttribute(ax::mojom::StringAttribute::kInputType)) {
    const std::string input_type = base::ToLowerASCII(base::TrimWhitespaceASCII(
        node.GetStringAttribute(ax::mojom::StringAttribute::kInputType),
        base::TRIM_ALL));
    if (input_type == "password") {
      return true;
    }
  }
  if (node.HasStringAttribute(ax::mojom::StringAttribute::kAutoComplete)) {
    if (IsSensitiveAutocomplete(
            node.GetStringAttribute(ax::mojom::StringAttribute::kAutoComplete))) {
      return true;
    }
  }
  return false;
}

bool HasProtectedDescribedBy(
    const ui::AXNodeData& node,
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map) {
  if (!node.HasIntListAttribute(ax::mojom::IntListAttribute::kDescribedbyIds)) {
    return false;
  }
  for (int32_t target_id :
       node.GetIntListAttribute(ax::mojom::IntListAttribute::kDescribedbyIds)) {
    auto it = node_map.find(static_cast<ui::AXNodeID>(target_id));
    if (it != node_map.end() && IsProtectedOrSecretNode(*it->second)) {
      return true;
    }
  }
  return false;
}

bool IsValueBearingControl(const ui::AXNodeData& node) {
  if (node.HasState(ax::mojom::State::kEditable)) {
    return true;
  }
  switch (node.role) {
    case ax::mojom::Role::kTextField:
    case ax::mojom::Role::kTextFieldWithComboBox:
    case ax::mojom::Role::kSearchBox:
    case ax::mojom::Role::kComboBoxGrouping:
    case ax::mojom::Role::kComboBoxMenuButton:
    case ax::mojom::Role::kComboBoxSelect:
    case ax::mojom::Role::kSpinButton:
    case ax::mojom::Role::kSlider:
    case ax::mojom::Role::kProgressIndicator:
    case ax::mojom::Role::kMeter:
    case ax::mojom::Role::kColorWell:
    case ax::mojom::Role::kDate:
    case ax::mojom::Role::kDateTime:
    case ax::mojom::Role::kInputTime:
      return true;
    default:
      return false;
  }
}

bool ShouldSuppressDuplicateTextChildren(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kButton:
    case ax::mojom::Role::kToggleButton:
    case ax::mojom::Role::kPopUpButton:
    case ax::mojom::Role::kComboBoxMenuButton:
    case ax::mojom::Role::kCheckBox:
    case ax::mojom::Role::kRadioButton:
    case ax::mojom::Role::kSwitch:
    case ax::mojom::Role::kTab:
    case ax::mojom::Role::kMenuItem:
    case ax::mojom::Role::kMenuItemCheckBox:
    case ax::mojom::Role::kMenuItemRadio:
    case ax::mojom::Role::kListBoxOption:
    case ax::mojom::Role::kMenuListOption:
    case ax::mojom::Role::kTreeItem:
    case ax::mojom::Role::kLink:
    case ax::mojom::Role::kHeading:
    case ax::mojom::Role::kParagraph:
    case ax::mojom::Role::kCode:
    case ax::mojom::Role::kStrong:
    case ax::mojom::Role::kEmphasis:
    case ax::mojom::Role::kMark:
    case ax::mojom::Role::kLabelText:
    case ax::mojom::Role::kLegend:
    case ax::mojom::Role::kCaption:
    case ax::mojom::Role::kColumnHeader:
    case ax::mojom::Role::kRowHeader:
    case ax::mojom::Role::kTerm:
    case ax::mojom::Role::kCell:
    case ax::mojom::Role::kGridCell:
      return true;
    default:
      return false;
  }
}

bool CanInlineSingleStaticTextChild(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kParagraph:
    case ax::mojom::Role::kCode:
    case ax::mojom::Role::kStrong:
    case ax::mojom::Role::kEmphasis:
    case ax::mojom::Role::kMark:
    case ax::mojom::Role::kLabelText:
    case ax::mojom::Role::kLegend:
    case ax::mojom::Role::kCaption:
    case ax::mojom::Role::kTerm:
    case ax::mojom::Role::kCell:
    case ax::mojom::Role::kGridCell:
    case ax::mojom::Role::kColumnHeader:
    case ax::mojom::Role::kRowHeader:
    case ax::mojom::Role::kHeading:
      return true;
    default:
      return false;
  }
}

bool CanSuppressDuplicateValueChildren(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kTextField:
    case ax::mojom::Role::kSearchBox:
    case ax::mojom::Role::kSpinButton:
      return true;
    default:
      return false;
  }
}

bool IsInformativeInputType(std::string_view input_type, ax::mojom::Role role) {
  if (input_type.empty() || input_type.size() > 20u) {
    return false;
  }
  if (input_type == "text" || input_type == "password") {
    return false;
  }
  if (input_type == "search" && role == ax::mojom::Role::kSearchBox) {
    return false;
  }
  for (char ch : input_type) {
    if (!((ch >= 'a' && ch <= 'z') || ch == '-')) {
      return false;
    }
  }
  return true;
}

std::string_view FormatLiveStatus(const ui::AXNodeData& node) {
  if (!node.HasStringAttribute(ax::mojom::StringAttribute::kLiveStatus)) {
    return {};
  }
  const std::string& status =
      node.GetStringAttribute(ax::mojom::StringAttribute::kLiveStatus);
  if (status == "polite" || status == "assertive") {
    return status;
  }
  return {};
}

std::string_view FormatAriaCurrent(const ui::AXNodeData& node) {
  if (!node.HasIntAttribute(ax::mojom::IntAttribute::kAriaCurrentState)) {
    return {};
  }
  const auto state = static_cast<ax::mojom::AriaCurrentState>(
      node.GetIntAttribute(ax::mojom::IntAttribute::kAriaCurrentState));
  switch (state) {
    case ax::mojom::AriaCurrentState::kTrue:
      return "true";
    case ax::mojom::AriaCurrentState::kPage:
      return "page";
    case ax::mojom::AriaCurrentState::kStep:
      return "step";
    case ax::mojom::AriaCurrentState::kLocation:
      return "location";
    case ax::mojom::AriaCurrentState::kDate:
      return "date";
    case ax::mojom::AriaCurrentState::kTime:
      return "time";
    default:
      return {};
  }
}

std::string_view FormatHasPopup(const ui::AXNodeData& node) {
  switch (node.GetHasPopup()) {
    case ax::mojom::HasPopup::kMenu:
      return "menu";
    case ax::mojom::HasPopup::kListbox:
      return "listbox";
    case ax::mojom::HasPopup::kTree:
      return "tree";
    case ax::mojom::HasPopup::kGrid:
      return "grid";
    case ax::mojom::HasPopup::kDialog:
      return "dialog";
    default:
      return {};
  }
}

bool NodeHasHighValueSemanticState(const ui::AXNodeData& node,
                                   bool is_protected) {
  if (is_protected || !FormatLiveStatus(node).empty() ||
      node.GetCheckedState() != ax::mojom::CheckedState::kNone ||
      (node.HasBoolAttribute(ax::mojom::BoolAttribute::kSelected) &&
       node.GetBoolAttribute(ax::mojom::BoolAttribute::kSelected)) ||
      node.HasState(ax::mojom::State::kExpanded) ||
      node.HasState(ax::mojom::State::kCollapsed) ||
      node.GetRestriction() != ax::mojom::Restriction::kNone ||
      node.HasState(ax::mojom::State::kRequired) ||
      node.GetInvalidState() == ax::mojom::InvalidState::kTrue ||
      node.GetBoolAttribute(ax::mojom::BoolAttribute::kModal) ||
      node.GetBoolAttribute(ax::mojom::BoolAttribute::kBusy) ||
      !FormatAriaCurrent(node).empty() || !FormatHasPopup(node).empty()) {
    return true;
  }
  if (node.HasStringAttribute(ax::mojom::StringAttribute::kDescription) &&
      !IsBlankSnapshotText(
          node.GetStringAttribute(ax::mojom::StringAttribute::kDescription))) {
    return true;
  }
  return false;
}

bool HasNonInlineTextBoxChildren(
    const ui::AXNodeData& node,
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map) {
  for (ui::AXNodeID child_id : node.child_ids) {
    auto it = node_map.find(child_id);
    if (it != node_map.end() &&
        it->second->role != ax::mojom::Role::kInlineTextBox) {
      return true;
    }
  }
  return false;
}

struct SnapshotRefAssigner {
  raw_ptr<std::unordered_map<std::string, std::pair<int, uint64_t>>>
      node_to_ref = nullptr;
  raw_ptr<int> next_ref_id = nullptr;
  uint64_t epoch = 0;
  size_t max_entries = 4096u;
  bool pruned_this_snapshot = false;
  int fallback_next_ref = 1;
  std::unordered_set<int> used_ref_ids;

  int Assign(std::string_view frame_id,
             std::string_view frame_doc_token,
             int dom_node_id) {
    if (!node_to_ref || !next_ref_id) {
      int rid = fallback_next_ref++;
      used_ref_ids.insert(rid);
      return rid;
    }
    if (*next_ref_id > 1000000000) {
      node_to_ref->clear();
      *next_ref_id = 1;
    }
    std::string key;
    key.reserve(frame_id.size() + frame_doc_token.size() + 18u);
    key.append(frame_id);
    key.push_back('\0');
    key.append(frame_doc_token);
    key.push_back('\0');
    key.append(base::NumberToString(dom_node_id));

    auto it = node_to_ref->find(key);
    if (it != node_to_ref->end() && !used_ref_ids.contains(it->second.first)) {
      it->second.second = epoch;
      used_ref_ids.insert(it->second.first);
      return it->second.first;
    }

    int rid = (*next_ref_id)++;
    while (used_ref_ids.contains(rid)) {
      rid = (*next_ref_id)++;
    }
    used_ref_ids.insert(rid);
    if (node_to_ref->size() >= max_entries && !pruned_this_snapshot) {
      // Prune at most once per snapshot to keep large trees strictly O(N).
      pruned_this_snapshot = true;
      for (auto pit = node_to_ref->begin(); pit != node_to_ref->end();) {
        if (pit->second.second + 1u < epoch) {
          pit = node_to_ref->erase(pit);
        } else {
          ++pit;
        }
      }
    }
    if (node_to_ref->size() < max_entries) {
      (*node_to_ref)[std::move(key)] = {rid, epoch};
    }
    return rid;
  }
};

int GetPreservedDomNodeId(const ui::AXNodeData& node, bool tree_was_combined) {
  if (node.HasIntAttribute(ax::mojom::IntAttribute::kDOMNodeIdDeprecated)) {
    const int preserved =
        node.GetIntAttribute(ax::mojom::IntAttribute::kDOMNodeIdDeprecated);
    return preserved > 0 ? preserved : 0;
  }
  if (tree_was_combined) {
    return 0;
  }
  return node.GetDOMNodeId();
}

int GetFirstChildDomNodeId(
    const ui::AXNodeData& node,
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    bool tree_was_combined) {
  for (ui::AXNodeID child_id : node.child_ids) {
    auto it = node_map.find(child_id);
    if (it != node_map.end()) {
      return GetPreservedDomNodeId(*it->second, tree_was_combined);
    }
  }
  return 0;
}

bool ShouldEmitRef(const ui::AXNodeData& node,
                   std::string_view name,
                   bool tree_was_combined) {
  if (node.HasState(ax::mojom::State::kIgnored) ||
      node.HasState(ax::mojom::State::kInvisible)) {
    return false;
  }
  if (GetPreservedDomNodeId(node, tree_was_combined) <= 0) {
    return false;
  }
  if (IsInteractiveOrFrameRole(node.role) ||
      node.role == ax::mojom::Role::kDialog ||
      node.role == ax::mojom::Role::kAlertDialog) {
    return true;
  }
  return node.HasState(ax::mojom::State::kFocusable) &&
         node.role != ax::mojom::Role::kRootWebArea &&
         node.role != ax::mojom::Role::kGenericContainer && !name.empty();
}

std::string NormalizeLinkHref(std::string_view raw_url,
                              std::string_view page_origin) {
  if (!page_origin.empty() && raw_url.starts_with(page_origin)) {
    std::string_view rest = raw_url.substr(page_origin.size());
    if (rest.empty()) {
      return "/";
    }
    if (rest[0] == '/' || rest[0] == '?' || rest[0] == '#') {
      return std::string(rest);
    }
  }
  return std::string(raw_url);
}

constexpr int kMaxSnapshotWalkDepth = 256;

bool IsCollapsibleContainerRole(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kGenericContainer:
    case ax::mojom::Role::kGroup:
    case ax::mojom::Role::kSection:
    case ax::mojom::Role::kRegion:
    case ax::mojom::Role::kSectionWithoutName:
      return true;
    default:
      return false;
  }
}

bool IsSimpleDedupWrapperRole(ax::mojom::Role role,
                              bool allow_semantic_wrappers) {
  if (role == ax::mojom::Role::kGenericContainer ||
      role == ax::mojom::Role::kNone) {
    return true;
  }
  if (!allow_semantic_wrappers) {
    return false;
  }
  switch (role) {
    case ax::mojom::Role::kCode:
    case ax::mojom::Role::kStrong:
    case ax::mojom::Role::kEmphasis:
    case ax::mojom::Role::kMark:
      return true;
    default:
      return false;
  }
}

bool HasUnemittedOrSensitiveChildAttrs(const ui::AXNodeData& node,
                                       bool allow_value_dedup,
                                       std::string_view node_name) {
  if (node.HasState(ax::mojom::State::kFocusable) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kUrl) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kDescription) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kRoleDescription) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kPlaceholder) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kAriaValueText) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kLiveStatus) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kInputType) ||
      node.HasStringAttribute(ax::mojom::StringAttribute::kAutoComplete) ||
      node.HasIntListAttribute(ax::mojom::IntListAttribute::kDescribedbyIds)) {
    return true;
  }
  if (!allow_value_dedup) {
    if (node.HasState(ax::mojom::State::kEditable) ||
        node.HasStringAttribute(ax::mojom::StringAttribute::kValue)) {
      return true;
    }
  } else if (node.HasStringAttribute(ax::mojom::StringAttribute::kValue)) {
    const std::string& val =
        node.GetStringAttribute(ax::mojom::StringAttribute::kValue);
    if (!val.empty() && val != node_name) {
      return true;
    }
  }
  return false;
}

std::string_view TryGetInlinedStaticText(
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    const std::unordered_map<ui::AXNodeID, std::string>& node_frames,
    const ui::AXNodeData& parent,
    const gfx::RectF& viewport_rect,
    bool only_within_viewport,
    bool tree_was_combined,
    const gfx::Vector2dF& child_origin,
    const std::unordered_map<ui::AXNodeID, gfx::Vector2dF>& container_origins) {
  if (parent.child_ids.size() != 1u) {
    return {};
  }
  if (parent.HasStringAttribute(ax::mojom::StringAttribute::kUrl) ||
      parent.HasStringAttribute(ax::mojom::StringAttribute::kRoleDescription) ||
      parent.HasStringAttribute(ax::mojom::StringAttribute::kValue) ||
      parent.HasStringAttribute(ax::mojom::StringAttribute::kAriaValueText) ||
      parent.HasStringAttribute(ax::mojom::StringAttribute::kPlaceholder) ||
      parent.HasStringAttribute(ax::mojom::StringAttribute::kInputType) ||
      parent.HasStringAttribute(ax::mojom::StringAttribute::kAutoComplete) ||
      parent.HasIntListAttribute(ax::mojom::IntListAttribute::kDescribedbyIds) ||
      IsValueBearingControl(parent)) {
    return {};
  }
  auto cit = node_map.find(parent.child_ids[0]);
  if (cit == node_map.end()) {
    return {};
  }
  const ui::AXNodeData* child = cit->second;
  if (child->role != ax::mojom::Role::kStaticText ||
      HasNonInlineTextBoxChildren(*child, node_map) ||
      child->HasState(ax::mojom::State::kIgnored) ||
      child->HasState(ax::mojom::State::kInvisible) ||
      child->GetBoolAttribute(ax::mojom::BoolAttribute::kClipsChildren) ||
      IsProtectedOrSecretNode(*child) ||
      NodeHasHighValueSemanticState(*child, /*is_protected=*/false)) {
    return {};
  }
  const std::string_view child_name =
      child->HasStringAttribute(ax::mojom::StringAttribute::kName)
          ? std::string_view(
                child->GetStringAttribute(ax::mojom::StringAttribute::kName))
          : std::string_view();
  if (HasUnemittedOrSensitiveChildAttrs(*child, /*allow_value_dedup=*/false,
                                        child_name)) {
    return {};
  }
  auto pfit = node_frames.find(parent.id);
  auto cfit = node_frames.find(child->id);
  if (pfit == node_frames.end() || cfit == node_frames.end() ||
      pfit->second != cfit->second) {
    return {};
  }
  if (IsBlankSnapshotText(child_name) ||
      ShouldEmitRef(*child, child_name, tree_was_combined)) {
    return {};
  }
  if (only_within_viewport && !viewport_rect.IsEmpty()) {
    gfx::RectF child_bounds = child->relative_bounds.bounds;
    if (child->relative_bounds.transform) {
      child_bounds = child->relative_bounds.transform->MapRect(child_bounds);
    }
    gfx::Vector2dF offset = child_origin;
    if (child->relative_bounds.offset_container_id != ui::kInvalidAXNodeID) {
      auto oit =
          container_origins.find(child->relative_bounds.offset_container_id);
      if (oit != container_origins.end()) {
        offset = oit->second;
      }
    }
    child_bounds.Offset(offset.x(), offset.y());
    if (!child_bounds.IsEmpty() && !child_bounds.Intersects(viewport_rect)) {
      return {};
    }
  }
  return child_name;
}

bool CollectPureRedundantText(
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    const ui::AXNodeData& node,
    bool tree_was_combined,
    bool only_within_viewport,
    bool allow_semantic_wrappers,
    bool allow_value_dedup,
    bool exact_match,
    int depth,
    size_t max_collect_bytes,
    size_t* visited_nodes,
    std::string* collected,
    bool* saw_non_blank_text) {
  constexpr int kMaxDedupDepth = 8;
  constexpr size_t kMaxDedupNodes = 16u;
  if (depth > kMaxDedupDepth || *visited_nodes >= kMaxDedupNodes) {
    return false;
  }
  ++(*visited_nodes);

  const std::string_view child_name =
      node.HasStringAttribute(ax::mojom::StringAttribute::kName)
          ? std::string_view(
                node.GetStringAttribute(ax::mojom::StringAttribute::kName))
          : std::string_view();
  if (IsProtectedOrSecretNode(node) ||
      NodeHasHighValueSemanticState(node, /*is_protected=*/false) ||
      HasUnemittedOrSensitiveChildAttrs(node, allow_value_dedup, child_name)) {
    return false;
  }

  const ax::mojom::Role role = node.role;
  if (role == ax::mojom::Role::kInlineTextBox) {
    return true;
  }
  if (role == ax::mojom::Role::kLineBreak) {
    return false;
  }

  if (ShouldEmitRef(node, child_name, tree_was_combined)) {
    return false;
  }

  const bool is_invisible =
      only_within_viewport && node.HasState(ax::mojom::State::kInvisible);
  if (role == ax::mojom::Role::kStaticText) {
    if (HasNonInlineTextBoxChildren(node, node_map)) {
      return false;
    }
    if (is_invisible || node.HasState(ax::mojom::State::kIgnored)) {
      return true;
    }
    if (child_name.empty()) {
      return true;
    }
    if (!IsBlankSnapshotText(child_name)) {
      *saw_non_blank_text = true;
    } else if (!exact_match && collected->empty()) {
      return true;
    }
    if (child_name.size() > max_collect_bytes - collected->size()) {
      return false;
    }
    collected->append(child_name);
    return true;
  }

  if (!IsSimpleDedupWrapperRole(role, allow_semantic_wrappers)) {
    return false;
  }
  if (!IsBlankSnapshotText(child_name)) {
    return false;
  }
  for (ui::AXNodeID child_id : node.child_ids) {
    auto it = node_map.find(child_id);
    if (it == node_map.end()) {
      continue;
    }
    if (!CollectPureRedundantText(
            node_map, *it->second, tree_was_combined, only_within_viewport,
            allow_semantic_wrappers, allow_value_dedup, exact_match, depth + 1,
            max_collect_bytes, visited_nodes, collected, saw_non_blank_text)) {
      return false;
    }
  }
  return true;
}

bool AllChildrenDuplicateText(
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    const ui::AXNodeData& parent,
    std::string_view expected_text,
    bool tree_was_combined,
    bool only_within_viewport,
    bool allow_semantic_wrappers,
    bool allow_value_dedup,
    bool exact_match) {
  if (parent.child_ids.empty()) {
    return false;
  }
  const std::string_view target =
      exact_match ? expected_text : TrimSnapshotWhitespace(expected_text);
  if (target.empty()) {
    return false;
  }
  const size_t max_collect_bytes = expected_text.size() + 64u;
  std::string collected;
  collected.reserve(std::min<size_t>(max_collect_bytes, 128u));
  size_t visited_nodes = 0;
  bool saw_non_blank_text = false;
  for (ui::AXNodeID child_id : parent.child_ids) {
    auto it = node_map.find(child_id);
    if (it == node_map.end()) {
      continue;
    }
    if (!CollectPureRedundantText(
            node_map, *it->second, tree_was_combined, only_within_viewport,
            allow_semantic_wrappers, allow_value_dedup, exact_match,
            /*depth=*/0, max_collect_bytes, &visited_nodes, &collected,
            &saw_non_blank_text)) {
      return false;
    }
  }
  if (!saw_non_blank_text) {
    return false;
  }
  return exact_match ? (collected == target)
                     : (TrimSnapshotWhitespace(collected) == target);
}

struct TableDimensions {
  int rows = 0;
  int cols = 0;
};

bool IsNestedTableBoundaryRole(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kTable:
    case ax::mojom::Role::kGrid:
    case ax::mojom::Role::kTreeGrid:
    case ax::mojom::Role::kLayoutTable:
    case ax::mojom::Role::kTableHeaderContainer:
      return true;
    default:
      return false;
  }
}

bool IsTableRowContainerRole(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kRowGroup:
    case ax::mojom::Role::kGenericContainer:
    case ax::mojom::Role::kNone:
    case ax::mojom::Role::kGroup:
      return true;
    default:
      return false;
  }
}

bool IsTableCellRole(ax::mojom::Role role) {
  switch (role) {
    case ax::mojom::Role::kCell:
    case ax::mojom::Role::kGridCell:
    case ax::mojom::Role::kColumnHeader:
    case ax::mojom::Role::kRowHeader:
      return true;
    default:
      return false;
  }
}

int GetEffectiveCellSpan(const ui::AXNodeData& cell,
                         ax::mojom::IntAttribute dom_attr,
                         ax::mojom::IntAttribute aria_attr) {
  if (cell.HasIntAttribute(dom_attr)) {
    const int val = cell.GetIntAttribute(dom_attr);
    if (val > 0) {
      return val;
    }
  }
  if (cell.HasIntAttribute(aria_attr)) {
    const int val = cell.GetIntAttribute(aria_attr);
    if (val > 0) {
      return val;
    }
  }
  return 1;
}

int CountCellsInTableRow(
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    const ui::AXNodeData& row,
    size_t* visited_nodes,
    size_t max_visited_nodes,
    bool* walk_complete,
    bool* cols_uncertain) {
  constexpr int kMaxReasonableSpan = 1000;
  int col_count = 0;
  std::vector<const ui::AXNodeData*> stack;
  for (auto it = row.child_ids.rbegin(); it != row.child_ids.rend(); ++it) {
    auto nit = node_map.find(*it);
    if (nit != node_map.end()) {
      stack.push_back(nit->second);
    }
  }
  while (!stack.empty() && *visited_nodes < max_visited_nodes) {
    const ui::AXNodeData* cur = stack.back();
    stack.pop_back();
    ++(*visited_nodes);

    const ax::mojom::Role role = cur->role;
    if (IsNestedTableBoundaryRole(role) || role == ax::mojom::Role::kRow) {
      continue;
    }
    if (IsTableCellRole(role)) {
      if (!cur->HasState(ax::mojom::State::kIgnored)) {
        const int row_span = GetEffectiveCellSpan(
            *cur, ax::mojom::IntAttribute::kTableCellRowSpan,
            ax::mojom::IntAttribute::kAriaCellRowSpan);
        const int col_span = GetEffectiveCellSpan(
            *cur, ax::mojom::IntAttribute::kTableCellColumnSpan,
            ax::mojom::IntAttribute::kAriaCellColumnSpan);
        if (row_span > 1 || col_span > kMaxReasonableSpan ||
            col_count > kMaxReasonableSpan - col_span) {
          *cols_uncertain = true;
        } else {
          col_count += col_span;
        }
      }
      continue;
    }
    if (role == ax::mojom::Role::kGenericContainer ||
        role == ax::mojom::Role::kNone || role == ax::mojom::Role::kGroup) {
      for (auto it = cur->child_ids.rbegin(); it != cur->child_ids.rend();
           ++it) {
        auto nit = node_map.find(*it);
        if (nit != node_map.end()) {
          stack.push_back(nit->second);
        }
      }
    }
  }
  if (!stack.empty()) {
    *walk_complete = false;
  }
  return col_count;
}

TableDimensions ComputeTableDimensions(
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    const ui::AXNodeData& table_node) {
  TableDimensions dims;
  bool unknown_rows = false;
  bool unknown_cols = false;

  if (table_node.HasIntAttribute(ax::mojom::IntAttribute::kTableRowCount)) {
    const int val =
        table_node.GetIntAttribute(ax::mojom::IntAttribute::kTableRowCount);
    if (val > 0) {
      dims.rows = val;
    }
  }
  if (dims.rows <= 0 &&
      table_node.HasIntAttribute(ax::mojom::IntAttribute::kAriaRowCount)) {
    const int val =
        table_node.GetIntAttribute(ax::mojom::IntAttribute::kAriaRowCount);
    if (val > 0) {
      dims.rows = val;
    } else if (val == -1) {
      unknown_rows = true;
    }
  }

  if (table_node.HasIntAttribute(ax::mojom::IntAttribute::kTableColumnCount)) {
    const int val =
        table_node.GetIntAttribute(ax::mojom::IntAttribute::kTableColumnCount);
    if (val > 0) {
      dims.cols = val;
    }
  }
  if (dims.cols <= 0 &&
      table_node.HasIntAttribute(ax::mojom::IntAttribute::kAriaColumnCount)) {
    const int val =
        table_node.GetIntAttribute(ax::mojom::IntAttribute::kAriaColumnCount);
    if (val > 0) {
      dims.cols = val;
    } else if (val == -1) {
      unknown_cols = true;
    }
  }

  const bool need_rows = (dims.rows <= 0 && !unknown_rows);
  const bool need_cols = (dims.cols <= 0 && !unknown_cols);
  if (!need_rows && !need_cols) {
    return dims;
  }

  constexpr size_t kMaxTableWalkNodes = 8192u;
  size_t visited_nodes = 0;
  int counted_rows = 0;
  int max_cols = 0;
  bool walk_complete = true;
  bool cols_uncertain = false;

  std::vector<const ui::AXNodeData*> stack;
  for (auto it = table_node.child_ids.rbegin();
       it != table_node.child_ids.rend(); ++it) {
    auto nit = node_map.find(*it);
    if (nit != node_map.end()) {
      stack.push_back(nit->second);
    }
  }
  while (!stack.empty() && visited_nodes < kMaxTableWalkNodes) {
    const ui::AXNodeData* cur = stack.back();
    stack.pop_back();
    ++visited_nodes;

    const ax::mojom::Role role = cur->role;
    if (IsNestedTableBoundaryRole(role)) {
      continue;
    }
    if (role == ax::mojom::Role::kRow) {
      if (!cur->HasState(ax::mojom::State::kIgnored)) {
        if (need_rows) {
          ++counted_rows;
        }
        if (need_cols && !cols_uncertain) {
          const int row_cells =
              CountCellsInTableRow(node_map, *cur, &visited_nodes,
                                   kMaxTableWalkNodes, &walk_complete,
                                   &cols_uncertain);
          if (!walk_complete) {
            break;
          }
          if (!cols_uncertain && row_cells > max_cols) {
            max_cols = row_cells;
          }
        }
      }
      continue;
    }
    if (IsTableRowContainerRole(role)) {
      for (auto it = cur->child_ids.rbegin(); it != cur->child_ids.rend();
           ++it) {
        auto nit = node_map.find(*it);
        if (nit != node_map.end()) {
          stack.push_back(nit->second);
        }
      }
    }
  }
  if (!stack.empty()) {
    walk_complete = false;
  }

  if (walk_complete) {
    if (need_rows) {
      dims.rows = counted_rows;
    }
    if (need_cols && !cols_uncertain) {
      dims.cols = max_cols;
    }
  }
  return dims;
}

struct SnapshotEmitOp {
  enum class Kind { kOpen, kClose };
  Kind kind = Kind::kOpen;
  bool visible = false;
  std::string text;
  std::string_view static_label;
  int ref_id = 0;
};

void EmitSnapshotOps(const std::vector<SnapshotEmitOp>& ops,
                     size_t max_chars,
                     std::string* content,
                     std::vector<std::pair<int, size_t>>* ref_end_offsets,
                     bool* truncated) {
  int depth = 0;
  std::vector<bool> vis_stack;
  vis_stack.reserve(64);
  for (const SnapshotEmitOp& op : ops) {
    if (op.kind == SnapshotEmitOp::Kind::kClose) {
      if (!vis_stack.empty()) {
        if (vis_stack.back()) {
          --depth;
        }
        vis_stack.pop_back();
      }
      continue;
    }
    vis_stack.push_back(op.visible);
    if (!op.visible) {
      continue;
    }
    if (content->size() >= max_chars) {
      if (truncated) {
        *truncated = true;
      }
      break;
    }
    if (depth > 0) {
      content->append(static_cast<size_t>(depth * 2), ' ');
    }
    if (!op.text.empty()) {
      content->append(op.text);
    } else {
      content->append(op.static_label);
    }
    if (op.ref_id > 0 && ref_end_offsets) {
      ref_end_offsets->emplace_back(op.ref_id, content->size());
    }
    content->push_back('\n');
    ++depth;
  }
}

void PrepassSnapshotTree(
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    const ui::AXNodeData* node,
    bool tree_was_combined,
    const std::string& current_frame_id,
    const std::unordered_map<std::string, std::string>& ax_tree_to_frame_id,
    std::string_view page_origin,
    std::unordered_map<ui::AXNodeID, std::string>* node_frames,
    std::vector<const ui::AXNodeData*>* dfs_nodes,
    std::unordered_map<std::string, int>* href_counts,
    std::unordered_map<std::string, int>* role_name_counts,
    int depth = 0) {
  if (!node || depth > kMaxSnapshotWalkDepth) {
    return;
  }

  std::string frame_for_subtree = current_frame_id;
  if (node->HasStringAttribute(ax::mojom::StringAttribute::kAppId)) {
    const std::string& node_ax_tree_id =
        node->GetStringAttribute(ax::mojom::StringAttribute::kAppId);
    auto fit = ax_tree_to_frame_id.find(node_ax_tree_id);
    if (fit != ax_tree_to_frame_id.end()) {
      frame_for_subtree = fit->second;
    }
  }

  (*node_frames)[node->id] = frame_for_subtree;
  dfs_nodes->push_back(node);

  const std::string_view name =
      node->HasStringAttribute(ax::mojom::StringAttribute::kName)
          ? std::string_view(
                node->GetStringAttribute(ax::mojom::StringAttribute::kName))
          : std::string_view();
  if (node->role == ax::mojom::Role::kLink &&
      node->HasStringAttribute(ax::mojom::StringAttribute::kUrl)) {
    const std::string rel_href = NormalizeLinkHref(
        node->GetStringAttribute(ax::mojom::StringAttribute::kUrl),
        page_origin);
    if (!rel_href.empty()) {
      (*href_counts)[rel_href] += 1;
    }
  }
  if (ShouldEmitRef(*node, name, tree_was_combined) && !name.empty()) {
    const std::string_view role_name(RoleToSnapshotName(node->role));
    std::string key;
    key.reserve(role_name.size() + 1u + name.size());
    key.append(role_name);
    key.push_back('\0');
    key.append(name);
    (*role_name_counts)[std::move(key)] += 1;
  }

  for (ui::AXNodeID child_id : node->child_ids) {
    auto it = node_map.find(child_id);
    if (it != node_map.end()) {
      PrepassSnapshotTree(node_map, it->second, tree_was_combined,
                          frame_for_subtree, ax_tree_to_frame_id, page_origin,
                          node_frames, dfs_nodes, href_counts,
                          role_name_counts, depth + 1);
    }
  }
}

size_t WalkSnapshotData(
    const std::unordered_map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
    const std::unordered_map<ui::AXNodeID, std::string>& node_frames,
    const std::unordered_map<std::string, std::string>& frame_id_to_doc_token,
    const std::string& main_frame_id,
    std::string_view page_origin,
    bool tree_was_combined,
    bool include_stable_locator,
    bool interactive_only,
    const std::unordered_map<std::string, int>& href_counts,
    const std::unordered_map<std::string, int>& role_name_counts,
    const ui::AXNodeData* node,
    const ui::AXNodeData* start_node,
    const gfx::RectF& viewport_rect,
    bool only_within_viewport,
    bool inside_protected,
    gfx::Vector2dF parent_origin,
    std::unordered_map<ui::AXNodeID, gfx::Vector2dF>* container_origins,
    int walk_depth,
    size_t max_chars,
    size_t* min_emitted_bytes,
    SnapshotRefAssigner* ref_assigner,
    std::vector<SnapshotEmitOp>* ops,
    base::ListValue* refs,
    bool* truncated) {
  if (!node || walk_depth > kMaxSnapshotWalkDepth) {
    return 0;
  }
  if (*min_emitted_bytes >= max_chars) {
    if (truncated) {
      *truncated = true;
    }
    return 0;
  }

  const ax::mojom::Role role = node->role;
  if (role == ax::mojom::Role::kInlineTextBox ||
      role == ax::mojom::Role::kLineBreak) {
    return 0;
  }

  const bool is_start = (node == start_node);
  const bool is_top_doc =
      (is_start && role == ax::mojom::Role::kRootWebArea);

  gfx::RectF bounds = node->relative_bounds.bounds;
  if (node->relative_bounds.transform) {
    bounds = node->relative_bounds.transform->MapRect(bounds);
  }
  gfx::Vector2dF origin = parent_origin;
  if (!is_top_doc &&
      node->relative_bounds.offset_container_id != ui::kInvalidAXNodeID) {
    auto it = container_origins->find(node->relative_bounds.offset_container_id);
    if (it != container_origins->end()) {
      origin = it->second;
    }
  }
  if (!is_top_doc) {
    bounds.Offset(origin.x(), origin.y());
  }

  // Always compute and store the container origin so scrolled or overflowing
  // descendants resolve coordinates accurately even if this node is offscreen.
  const int scroll_x =
      node->HasIntAttribute(ax::mojom::IntAttribute::kScrollX)
          ? node->GetIntAttribute(ax::mojom::IntAttribute::kScrollX)
          : 0;
  const int scroll_y =
      node->HasIntAttribute(ax::mojom::IntAttribute::kScrollY)
          ? node->GetIntAttribute(ax::mojom::IntAttribute::kScrollY)
          : 0;
  const gfx::Vector2dF child_origin(
      (is_top_doc ? 0.0f : bounds.x()) - static_cast<float>(scroll_x),
      (is_top_doc ? 0.0f : bounds.y()) - static_cast<float>(scroll_y));
  (*container_origins)[node->id] = child_origin;

  const bool is_protected_self = IsProtectedOrSecretNode(*node);
  const bool is_protected_context = inside_protected || is_protected_self;

  const std::string_view raw_name =
      node->HasStringAttribute(ax::mojom::StringAttribute::kName)
          ? std::string_view(
                node->GetStringAttribute(ax::mojom::StringAttribute::kName))
          : std::string_view();
  const bool redact_static_text =
      inside_protected && role == ax::mojom::Role::kStaticText;
  const bool redact_descendant_name =
      inside_protected &&
      (role == ax::mojom::Role::kStaticText || !IsInteractiveOrFrameRole(role));
  const bool redact_control_name =
      is_protected_self &&
      (node->GetNameFrom() == ax::mojom::NameFrom::kPlaceholder ||
       node->GetNameFrom() == ax::mojom::NameFrom::kContents ||
       raw_name == node->GetStringAttribute(ax::mojom::StringAttribute::kValue));
  const std::string_view name = (redact_descendant_name || redact_control_name)
                                    ? std::string_view()
                                    : raw_name;

  const bool is_invisible =
      only_within_viewport && !is_start &&
      node->HasState(ax::mojom::State::kInvisible);
  const bool is_blank_static_text =
      (role == ax::mojom::Role::kStaticText &&
       (redact_static_text || IsBlankSnapshotText(name)));
  const bool in_viewport =
      !only_within_viewport || is_start || viewport_rect.IsEmpty() ||
      bounds.IsEmpty() || bounds.Intersects(viewport_rect);
  const bool node_visible_for_emit =
      !is_invisible && !is_blank_static_text && in_viewport;

  const int dom_node_id = GetPreservedDomNodeId(*node, tree_was_combined);
  const bool emit_ref =
      node_visible_for_emit && ShouldEmitRef(*node, name, tree_was_combined);
  const bool has_semantic_state =
      NodeHasHighValueSemanticState(*node, is_protected_self);
  const bool skip_ignored =
      !is_start && !emit_ref && node->HasState(ax::mojom::State::kIgnored);

  const bool should_emit_node =
      node_visible_for_emit && !skip_ignored &&
      (!interactive_only || is_start || emit_ref);
  const char* role_str = RoleToSnapshotName(role);
  const std::string_view role_view(role_str);
  const std::string_view display_role_view(
      DisplayRoleName(role, role_str, emit_ref));

  const bool always_collapse =
      !is_start && !emit_ref && name.empty() && !has_semantic_state &&
      role == ax::mojom::Role::kNone;
  const bool can_keep_as_group =
      !is_start && !emit_ref && name.empty() && !has_semantic_state &&
      !skip_ignored && !interactive_only && !is_invisible &&
      IsCollapsibleContainerRole(role);
  const bool emitted_line =
      should_emit_node && !always_collapse && !can_keep_as_group;

  const bool has_op = emitted_line || can_keep_as_group;
  size_t open_idx = 0;
  std::string_view inlined_child_text;
  std::string emitted_value;
  bool value_emitted_untruncated = false;
  if (emitted_line) {
    if (!is_start && !emit_ref && name.empty() && !is_protected_context &&
        !has_semantic_state && CanInlineSingleStaticTextChild(role)) {
      inlined_child_text = TryGetInlinedStaticText(
          node_map, node_frames, *node, viewport_rect, only_within_viewport,
          tree_was_combined, child_origin, *container_origins);
    }
    const std::string_view line_name =
        inlined_child_text.empty() ? name : inlined_child_text;

    std::string line;
    line.reserve(display_role_view.size() + line_name.size() + 32u);
    line.append(display_role_view);
    if (!line_name.empty()) {
      AppendEscapedName(&line, line_name);
    }

    if (role == ax::mojom::Role::kHeading &&
        node->HasIntAttribute(ax::mojom::IntAttribute::kHierarchicalLevel)) {
      const int heading_level =
          node->GetIntAttribute(ax::mojom::IntAttribute::kHierarchicalLevel);
      if (heading_level >= 1 && heading_level <= 6) {
        line.append(" level=");
        line.append(base::NumberToString(heading_level));
      }
    }

    if (!is_protected_context &&
        node->HasStringAttribute(ax::mojom::StringAttribute::kInputType) &&
        role == ax::mojom::Role::kTextField) {
      const std::string input_type_str = base::ToLowerASCII(
          base::TrimWhitespaceASCII(
              node->GetStringAttribute(ax::mojom::StringAttribute::kInputType),
              base::TRIM_ALL));
      if (IsInformativeInputType(input_type_str, role)) {
        line.append(" type=");
        line.append(input_type_str);
      }
    }

    constexpr size_t kMaxSnapshotAttrBytes = 160u;
    // Emit safe non-secret form values; NEVER emit protected/password values.
    if (!is_protected_context && IsValueBearingControl(*node)) {
      if (node->HasStringAttribute(
              ax::mojom::StringAttribute::kAriaValueText)) {
        const std::string& aria_val_text =
            node->GetStringAttribute(ax::mojom::StringAttribute::kAriaValueText);
        if (!IsBlankSnapshotText(aria_val_text)) {
          emitted_value = aria_val_text;
        }
      }
      if (emitted_value.empty() &&
          node->HasStringAttribute(ax::mojom::StringAttribute::kValue)) {
        const std::string& raw_val =
            node->GetStringAttribute(ax::mojom::StringAttribute::kValue);
        if (!raw_val.empty()) {
          emitted_value = raw_val;
        }
      }
      if (emitted_value.empty() &&
          (role == ax::mojom::Role::kSlider ||
           role == ax::mojom::Role::kSpinButton ||
           role == ax::mojom::Role::kProgressIndicator ||
           role == ax::mojom::Role::kMeter) &&
          node->HasFloatAttribute(ax::mojom::FloatAttribute::kValueForRange)) {
        const float range_val =
            node->GetFloatAttribute(ax::mojom::FloatAttribute::kValueForRange);
        if (std::isfinite(range_val)) {
          emitted_value = base::NumberToString(static_cast<double>(range_val));
        }
      }
      if (!emitted_value.empty() && emitted_value != name) {
        value_emitted_untruncated =
            (emitted_value.size() <= kMaxSnapshotAttrBytes);
        AppendTruncatedEscapedAttr(&line, " value=", emitted_value,
                                   kMaxSnapshotAttrBytes);
      }
    }

    std::string emitted_placeholder;
    if (!is_protected_context && emitted_value.empty() &&
        node->HasStringAttribute(ax::mojom::StringAttribute::kPlaceholder)) {
      const std::string& placeholder_str =
          node->GetStringAttribute(ax::mojom::StringAttribute::kPlaceholder);
      if (!IsBlankSnapshotText(placeholder_str) && placeholder_str != name) {
        emitted_placeholder = placeholder_str;
        AppendTruncatedEscapedAttr(&line, " placeholder=", placeholder_str,
                                   kMaxSnapshotAttrBytes);
      }
    }

    if (!is_protected_context &&
        node->HasStringAttribute(ax::mojom::StringAttribute::kDescription) &&
        !HasProtectedDescribedBy(*node, node_map)) {
      const std::string& desc_str =
          node->GetStringAttribute(ax::mojom::StringAttribute::kDescription);
      if (!IsBlankSnapshotText(desc_str) && desc_str != name &&
          desc_str != emitted_placeholder &&
          !(value_emitted_untruncated && desc_str == emitted_value)) {
        AppendTruncatedEscapedAttr(&line, " desc=", desc_str,
                                   kMaxSnapshotAttrBytes);
      }
    }

    std::string rel_href;
    if (role == ax::mojom::Role::kLink &&
        node->HasStringAttribute(ax::mojom::StringAttribute::kUrl)) {
      rel_href = NormalizeLinkHref(
          node->GetStringAttribute(ax::mojom::StringAttribute::kUrl),
          page_origin);
    }
    std::string stable_loc;
    if (include_stable_locator && emit_ref) {
      if (IsValidHrefLocator(rel_href)) {
        auto it = href_counts.find(rel_href);
        if (it != href_counts.end() && it->second == 1) {
          stable_loc = "href:" + rel_href;
        }
      }
      if (stable_loc.empty() && role_view != "unknown" &&
          IsValidRoleLocatorName(name)) {
        std::string key;
        key.reserve(role_view.size() + 1u + name.size());
        key.append(role_view);
        key.push_back('\0');
        key.append(name);
        auto it = role_name_counts.find(key);
        if (it != role_name_counts.end() && it->second == 1) {
          stable_loc = std::string("role:") + role_str + "[name=\"";
          stable_loc.append(name);
          stable_loc.append("\"]");
        }
      }
    }

    if (!rel_href.empty() && !stable_loc.starts_with("href:")) {
      line.append(" url=");
      AppendEscapedQuotedString(&line, rel_href);
    }

    switch (node->GetCheckedState()) {
      case ax::mojom::CheckedState::kTrue:
        line.append(" checked=true");
        break;
      case ax::mojom::CheckedState::kFalse:
        line.append(" checked=false");
        break;
      case ax::mojom::CheckedState::kMixed:
        line.append(" checked=mixed");
        break;
      default:
        break;
    }
    if (node->HasBoolAttribute(ax::mojom::BoolAttribute::kSelected) &&
        node->GetBoolAttribute(ax::mojom::BoolAttribute::kSelected)) {
      line.append(" selected");
    }
    if (node->HasState(ax::mojom::State::kExpanded)) {
      line.append(" expanded");
    } else if (node->HasState(ax::mojom::State::kCollapsed)) {
      line.append(" collapsed");
    }
    switch (node->GetRestriction()) {
      case ax::mojom::Restriction::kDisabled:
        line.append(" disabled");
        break;
      case ax::mojom::Restriction::kReadOnly:
        line.append(" readonly");
        break;
      default:
        break;
    }
    if (node->HasState(ax::mojom::State::kRequired)) {
      line.append(" required");
    }
    if (node->GetInvalidState() == ax::mojom::InvalidState::kTrue) {
      line.append(" invalid");
    }
    if (is_protected_self) {
      line.append(" protected");
    }
    if (node->GetBoolAttribute(ax::mojom::BoolAttribute::kModal)) {
      line.append(" modal");
    }
    if (node->GetBoolAttribute(ax::mojom::BoolAttribute::kBusy)) {
      line.append(" busy");
    }
    const std::string_view aria_current = FormatAriaCurrent(*node);
    if (!aria_current.empty()) {
      line.append(" current=");
      line.append(aria_current);
    }
    const std::string_view live_status = FormatLiveStatus(*node);
    if (!live_status.empty()) {
      line.append(" live=");
      line.append(live_status);
    }
    const std::string_view has_popup = FormatHasPopup(*node);
    if (!has_popup.empty()) {
      line.append(" haspopup=");
      line.append(has_popup);
    }
    if (role == ax::mojom::Role::kTable || role == ax::mojom::Role::kGrid ||
        role == ax::mojom::Role::kTreeGrid) {
      const TableDimensions dims = ComputeTableDimensions(node_map, *node);
      if (dims.rows > 0) {
        line.append(" rows=");
        line.append(base::NumberToString(dims.rows));
      }
      if (dims.cols > 0) {
        line.append(" cols=");
        line.append(base::NumberToString(dims.cols));
      }
    }

    int emitted_ref_id = 0;
    if (emit_ref) {
      auto frame_it = node_frames.find(node->id);
      const std::string& owning_frame =
          frame_it != node_frames.end() ? frame_it->second : main_frame_id;
      auto frame_doc_it = frame_id_to_doc_token.find(owning_frame);
      const std::string_view frame_doc_token =
          frame_doc_it != frame_id_to_doc_token.end()
              ? std::string_view(frame_doc_it->second)
              : std::string_view();
      emitted_ref_id =
          ref_assigner->Assign(owning_frame, frame_doc_token, dom_node_id);
      line.append(" [ref=");
      line.append(base::NumberToString(emitted_ref_id));
      if (!stable_loc.empty()) {
        line.append(", loc=");
        line.append(stable_loc);
      }
      line.push_back(']');

      base::DictValue ref_item;
      ref_item.Set("refId", emitted_ref_id);
      ref_item.Set("backendNodeId", dom_node_id);
      ref_item.Set("role", role_str);
      if (!name.empty()) {
        ref_item.Set("name", name);
      }
      if (!owning_frame.empty() && owning_frame != main_frame_id) {
        ref_item.Set("frameId", owning_frame);
      }
      refs->Append(std::move(ref_item));
    }

    *min_emitted_bytes += line.size() + 1u;
    open_idx = ops->size();
    SnapshotEmitOp open_op;
    open_op.kind = SnapshotEmitOp::Kind::kOpen;
    open_op.visible = true;
    open_op.text = std::move(line);
    open_op.ref_id = emitted_ref_id;
    ops->push_back(std::move(open_op));
  } else if (can_keep_as_group) {
    open_idx = ops->size();
    SnapshotEmitOp open_op;
    open_op.kind = SnapshotEmitOp::Kind::kOpen;
    open_op.visible = false;
    open_op.static_label = display_role_view;
    ops->push_back(std::move(open_op));
  }

  // Never skip recursing into descendants unless the node clips its children
  // and lies outside the non-empty viewport.
  const bool clips_children =
      node->GetBoolAttribute(ax::mojom::BoolAttribute::kClipsChildren);
  if (only_within_viewport && !is_start && clips_children &&
      !viewport_rect.IsEmpty() && !bounds.IsEmpty() &&
      !bounds.Intersects(viewport_rect)) {
    if (has_op) {
      SnapshotEmitOp close_op;
      close_op.kind = SnapshotEmitOp::Kind::kClose;
      ops->push_back(std::move(close_op));
    }
    return emitted_line ? 1u : 0u;
  }

  const bool skip_dup_name_children =
      emitted_line && !is_protected_context &&
      ShouldSuppressDuplicateTextChildren(role) && !name.empty() &&
      AllChildrenDuplicateText(node_map, *node, name, tree_was_combined,
                               only_within_viewport,
                               /*allow_semantic_wrappers=*/true,
                               /*allow_value_dedup=*/false,
                               /*exact_match=*/false);
  const bool skip_dup_value_children =
      !skip_dup_name_children && emitted_line && !is_protected_context &&
      value_emitted_untruncated && CanSuppressDuplicateValueChildren(role) &&
      AllChildrenDuplicateText(node_map, *node, emitted_value,
                               tree_was_combined, only_within_viewport,
                               /*allow_semantic_wrappers=*/false,
                               /*allow_value_dedup=*/true,
                               /*exact_match=*/true);
  const bool skip_dup_children =
      !inlined_child_text.empty() || skip_dup_name_children ||
      skip_dup_value_children;

  size_t emitted_children = 0;
  if (!skip_dup_children) {
    const ui::AXNodeData* pending_label = nullptr;
    for (ui::AXNodeID child_id : node->child_ids) {
      auto it = node_map.find(child_id);
      if (it == node_map.end()) {
        continue;
      }
      if (*min_emitted_bytes >= max_chars) {
        if (truncated) {
          *truncated = true;
        }
        break;
      }
      const size_t begin_child = ops->size();
      emitted_children += WalkSnapshotData(
          node_map, node_frames, frame_id_to_doc_token, main_frame_id,
          page_origin, tree_was_combined, include_stable_locator,
          interactive_only, href_counts, role_name_counts, it->second,
          start_node, viewport_rect, only_within_viewport, is_protected_context,
          child_origin, container_origins, walk_depth + 1, max_chars,
          min_emitted_bytes, ref_assigner, ops, refs, truncated);

      // Keep the name on the actionable field. Only fold an immediately
      // preceding plain label when AX explicitly associates the two AND the
      // same string was actually emitted on this field. Never drop a label
      // for an offscreen, filtered, redacted or truncated-away field.
      const ui::AXNodeData& child = *it->second;
      if (pending_label && ops->size() > begin_child &&
          (*ops)[begin_child].ref_id > 0 && IsValueBearingControl(child)) {
        const auto& labels = child.GetIntListAttribute(
            ax::mojom::IntListAttribute::kLabelledbyIds);
        const std::string& field_name =
            child.GetStringAttribute(ax::mojom::StringAttribute::kName);
        if (labels.size() == 1u && labels.front() == pending_label->id &&
            !field_name.empty() && !IsProtectedOrSecretNode(child)) {
          std::string quoted;
          AppendEscapedName(&quoted, field_name);
          SnapshotEmitOp& label = (*ops)[begin_child - 2];
          const std::string& field = (*ops)[begin_child].text;
          if (label.text == "labelText" + quoted &&
              field.starts_with(std::string(RoleToSnapshotName(child.role)) +
                                quoted)) {
            label.visible = false;
            *min_emitted_bytes -= label.text.size() + 1u;
            --emitted_children;
          }
        }
      }
      pending_label = child.role == ax::mojom::Role::kLabelText &&
                              ops->size() == begin_child + 2u &&
                              (*ops)[begin_child].visible &&
                              (*ops)[begin_child].ref_id == 0
                          ? &child
                          : nullptr;
    }
  }

  if (has_op) {
    SnapshotEmitOp close_op;
    close_op.kind = SnapshotEmitOp::Kind::kClose;
    ops->push_back(std::move(close_op));
    if (can_keep_as_group) {
      if (emitted_children >= 2u) {
        (*ops)[open_idx].visible = true;
        *min_emitted_bytes += display_role_view.size() + 1u;
        return 1u;
      }
      return emitted_children;
    }
    return 1u;
  }
  return emitted_children;
}

}  // namespace

// static
void EgoShellHost::StartFromCommandLine(
    content::BrowserContext* browser_context,
    ShellWindowOps window_ops) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  const base::CommandLine* cmd = base::CommandLine::ForCurrentProcess();
  if (!cmd || !cmd->HasSwitch(kEgoPipeSwitch)) {
    return;
  }
  const std::string pipe_name = cmd->GetSwitchValueASCII(kEgoPipeSwitch);
  if (pipe_name.empty()) {
    LOG(WARNING) << "--" << kEgoPipeSwitch << " requires a pipe path";
    return;
  }
  if (g_shell_host) {
    return;
  }
  auto host =
      std::make_unique<EgoShellHost>(browser_context, std::move(window_ops));
  if (cmd->HasSwitch(kEgoHumanTokenSwitch)) {
    // The launcher keeps the bearer token out of Chromium's command line.
    // Keep the original switch for older embedders that pass a raw token.
    const std::string credential = cmd->GetSwitchValueASCII(kEgoHumanTokenSwitch);
    constexpr std::string_view kDigestPrefix = "sha256:";
    if (credential.starts_with(kDigestPrefix)) {
      std::array<uint8_t, crypto::hash::kSha256Size> digest;
      if (!base::HexStringToSpan(
              std::string_view(credential).substr(kDigestPrefix.size()),
              digest)) {
        LOG(ERROR) << "Invalid human control verifier";
        return;
      }
      host->human_token_digest_ = digest;
    } else if (!credential.empty()) {
      host->SetHumanToken(credential);
    } else {
      LOG(ERROR) << "Empty human control verifier";
      return;
    }
  }
  if (cmd->HasSwitch(kEgoDefaultPolicySwitch)) {
    host->SetInitialDefaultPolicy(
        cmd->GetSwitchValueASCII(kEgoDefaultPolicySwitch));
  }
  if (cmd->HasSwitch(kEgoAutoGuardSwitch)) {
    const std::string val =
        base::ToLowerASCII(base::TrimWhitespaceASCII(
            cmd->GetSwitchValueASCII(kEgoAutoGuardSwitch), base::TRIM_ALL));
    // Fail closed to auto-guard enabled for any unrecognized value.
    const bool enabled = !(val == "0" || val == "false" || val == "off");
    host->SetInitialAutoGuardEnabled(enabled);
  }
  if (cmd->HasSwitch(kEgoEphemeralTasksSwitch)) {
    const std::string val =
        base::ToLowerASCII(base::TrimWhitespaceASCII(
            cmd->GetSwitchValueASCII(kEgoEphemeralTasksSwitch), base::TRIM_ALL));
    // Bare switch or unrecognized value fails closed to requiring ephemeral.
    const bool required = !(val == "0" || val == "false" || val == "off");
    host->SetInitialRequireEphemeral(required);
  }
  if (cmd->HasSwitch(kEgoStartPausedSwitch)) {
    host->SetStartPaused(/*paused=*/true, "human_paused");
  }
  if (cmd->HasSwitch(kEgoRequireHydrationSwitch)) {
    host->SetRequireHydration(/*required=*/true);
  }
  if (!host->Start(pipe_name)) {
    LOG(ERROR) << "Failed to start EgoShellHost on pipe: " << pipe_name;
    return;
  }
  LOG(INFO) << "MY_EGO_M1_LISTENING " << pipe_name;
  g_shell_host = host.release();
}

// static
void EgoShellHost::ShutdownGlobal() {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_shell_host) {
    return;
  }
  EgoShellHost* host = g_shell_host;
  g_shell_host = nullptr;
  host->Stop();
  delete host;
}

// static
void EgoShellHost::NotifyPermissionPrompt(int64_t space_id,
                                          const std::string& reason_key) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_shell_host) {
    return;
  }
  g_shell_host->OnPermissionPromptForSpace(space_id, reason_key);
}

// static
void EgoShellHost::NotifyPermissionPromptForWebContents(
    content::WebContents* web_contents,
    const std::string& reason) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_shell_host || !web_contents) {
    return;
  }
  g_shell_host->OnPermissionPromptForWebContents(web_contents, reason);
}

// static
void EgoShellHost::OnProfileDestroyed(content::BrowserContext* browser_context) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_shell_host || !browser_context) {
    return;
  }
  g_shell_host->OnProfileDestroyedOnUiThread(browser_context);
}

// static
void EgoShellHost::OnSpaceBrowserClosed(int64_t space_id) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_shell_host) {
    return;
  }
  g_shell_host->OnSpaceBrowserClosedOnUiThread(space_id);
}

// static
int64_t EgoShellHost::RegisterUserWindow(
    content::BrowserContext* browser_context,
    const std::string& profile_id,
    const std::string& profile_name,
    const std::vector<content::WebContents*>& initial_tabs) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_shell_host) {
    return 0;
  }
  return g_shell_host->RegisterUserWindowOnUiThread(
      browser_context, profile_id, profile_name, initial_tabs);
}

// static
void EgoShellHost::UpdateSpaceTabsMetadata(
    int64_t space_id,
    const std::vector<content::WebContents*>& tabs) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_shell_host) {
    return;
  }
  g_shell_host->UpdateSpaceTabsMetadataOnUiThread(space_id, tabs);
}

void EgoShellHost::OnPermissionPromptForSpace(int64_t space_id,
                                              const std::string& reason_key) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto it = task_spaces_.find(space_id);
  if (it == task_spaces_.end()) {
    return;
  }
  TaskSpaceEntry& space = it->second;
  if (space.ownership != "agent") {
    return;
  }
  ++space.control_generation;
  space.ownership = "agentDelegatedToUser";
  space.state = "user_in_control";
  space.claim_approved = false;
  space.agent_active = false;
  const std::string effective =
      reason_key.empty() ? std::string(ipc::kReasonPermissionPrompt)
                         : reason_key;
  space.user_control_reason = effective;
  space.hand_off_reason = effective;
  if (window_ops_.set_agent_task_state) {
    window_ops_.set_agent_task_state.Run(space.id, std::string());
  }
  DetachSentinelsForSpace(&space);
  DetachClientCdpSessionsForSpace(space.id);
  UpdateSpaceCapturers(&space, /*enabled=*/false);
}

void EgoShellHost::OnPermissionPromptForWebContents(
    content::WebContents* web_contents,
    const std::string& reason) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!web_contents) {
    return;
  }
  for (auto& [id, space] : task_spaces_) {
    (void)id;
    for (const auto& tab : space.tabs) {
      if (tab.web_contents.get() == web_contents) {
        OnPermissionPromptForSpace(space.id, reason);
        return;
      }
    }
  }
  for (auto& [id, space] : task_spaces_) {
    (void)id;
    SyncTabsFromEmbedder(&space);
    for (const auto& tab : space.tabs) {
      if (tab.web_contents.get() == web_contents) {
        OnPermissionPromptForSpace(space.id, reason);
        return;
      }
    }
  }
}

void EgoShellHost::OnProfileDestroyedOnUiThread(
    content::BrowserContext* browser_context) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!browser_context) {
    return;
  }
  if (browser_context_.get() == browser_context) {
    browser_context_ = nullptr;
  }
  std::vector<int64_t> bound_spaces;
  for (auto& [id, space] : task_spaces_) {
    if (space.profile_context.get() == browser_context) {
      space.profile_context = nullptr;
      bound_spaces.push_back(id);
    }
  }
  for (int64_t space_id : bound_spaces) {
    OnSpaceBrowserClosedOnUiThread(space_id);
  }
}

void EgoShellHost::OnSpaceBrowserClosedOnUiThread(int64_t space_id) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto space_it = task_spaces_.find(space_id);
  if (space_it == task_spaces_.end()) {
    return;
  }
  content::BrowserContext* ephemeral_ctx =
      (space_it->second.is_ephemeral_profile && space_it->second.profile_context)
          ? space_it->second.profile_context.get()
          : nullptr;
  space_it->second.profile_context = nullptr;
  DetachSentinelsForSpace(&space_it->second);
  DetachClientCdpSessionsForSpace(space_id);
  task_spaces_.erase(space_it);
  for (auto it = client_selected_space_.begin();
       it != client_selected_space_.end();) {
    if (it->second == space_id) {
      it = client_selected_space_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto it = cdp_session_to_space_.begin();
       it != cdp_session_to_space_.end();) {
    if (it->second == space_id) {
      cdp_session_to_client_.erase(it->first);
      cdp_session_to_target_.erase(it->first);
      it = cdp_session_to_space_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto it = pending_sentinel_dialog_handles_.begin();
       it != pending_sentinel_dialog_handles_.end();) {
    auto tit = target_to_space_.find(it->second.target_id);
    if (tit != target_to_space_.end() && tit->second == space_id) {
      it = pending_sentinel_dialog_handles_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto it = pending_sentinel_network_bodies_.begin();
       it != pending_sentinel_network_bodies_.end();) {
    if (it->second.space_id == space_id) {
      it = pending_sentinel_network_bodies_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto it = pending_sentinel_attaches_.begin();
       it != pending_sentinel_attaches_.end();) {
    auto tit = target_to_space_.find(it->second);
    if (tit != target_to_space_.end() && tit->second == space_id) {
      it = pending_sentinel_attaches_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto it = target_to_space_.begin(); it != target_to_space_.end();) {
    if (it->second == space_id) {
      open_dialogs_by_target_.erase(it->first);
      if (auto sit = sentinel_target_to_session_.find(it->first);
          sit != sentinel_target_to_session_.end()) {
        sentinel_network_enabled_sessions_.erase(sit->second);
        sentinel_session_to_target_.erase(sit->second);
        sentinel_target_to_session_.erase(sit);
      }
      it = target_to_space_.erase(it);
    } else {
      ++it;
    }
  }
  if (ephemeral_ctx && window_ops_.destroy_ephemeral_profile) {
    bool still_referenced = false;
    for (const auto& [id, remaining] : task_spaces_) {
      (void)id;
      if (remaining.profile_context.get() == ephemeral_ctx) {
        still_referenced = true;
        break;
      }
    }
    if (!still_referenced) {
      window_ops_.destroy_ephemeral_profile.Run(ephemeral_ctx);
    }
  }
}

int64_t EgoShellHost::RegisterUserWindowOnUiThread(
    content::BrowserContext* browser_context,
    const std::string& profile_id,
    const std::string& profile_name,
    const std::vector<content::WebContents*>& initial_tabs) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  TaskSpaceEntry space;
  space.id = next_space_id_++;
  space.task_id = "user-" + std::to_string(space.id);
  space.created_by = "user";
  space.ownership = "user";
  space.state = "user";
  space.owner_principal.clear();
  space.claim_approved = false;
  space.profile_id = profile_id.empty() ? "Default" : profile_id;
  space.profile_name = profile_name.empty() ? space.profile_id : profile_name;
  space.profile_context = browser_context;

  for (content::WebContents* wc : initial_tabs) {
    if (!wc) {
      continue;
    }
    EgoCdpBridge::EnsureReceiptObserverForWebContents(wc);
    TabEntry entry;
    entry.web_contents = wc->GetWeakPtr();
    entry.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
    entry.target_id =
        entry.agent_host ? entry.agent_host->GetId() : std::string();
    if (!entry.target_id.empty()) {
      target_to_space_[entry.target_id] = space.id;
    }
    space.tabs.push_back(std::move(entry));
  }
  RefreshRecentTabTitles(&space);
  space.name = space.recent_tab_titles.empty()
                   ? ("User Window " + std::to_string(space.id))
                   : space.recent_tab_titles.front();
  const int64_t new_id = space.id;
  task_spaces_.emplace(new_id, std::move(space));
  return new_id;
}

void EgoShellHost::UpdateSpaceTabsMetadataOnUiThread(
    int64_t space_id,
    const std::vector<content::WebContents*>& tabs) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto it = task_spaces_.find(space_id);
  if (it == task_spaces_.end()) {
    return;
  }
  TaskSpaceEntry& space = it->second;
  std::vector<TabEntry> synced;
  synced.reserve(tabs.size());
  std::vector<std::string> new_sentinel_targets;
  for (content::WebContents* wc : tabs) {
    if (!wc) {
      continue;
    }
    EgoCdpBridge::EnsureReceiptObserverForWebContents(wc);
    bool found = false;
    for (auto& existing : space.tabs) {
      if (existing.web_contents.get() == wc) {
        if (!existing.agent_host) {
          existing.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
          existing.target_id = existing.agent_host
                                   ? existing.agent_host->GetId()
                                   : std::string();
        }
        if (!existing.target_id.empty()) {
          target_to_space_[existing.target_id] = space.id;
        }
        synced.push_back(std::move(existing));
        found = true;
        break;
      }
    }
    if (!found) {
      TabEntry entry;
      entry.web_contents = wc->GetWeakPtr();
      entry.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
      entry.target_id =
          entry.agent_host ? entry.agent_host->GetId() : std::string();
      if (!entry.target_id.empty()) {
        target_to_space_[entry.target_id] = space.id;
        if (space.ownership == "agent") {
          new_sentinel_targets.push_back(entry.target_id);
        }
      }
      if (space.ownership == "agent") {
        entry.capturer_handle = wc->IncrementCapturerCount(
            gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/false,
            /*is_activity=*/true);
      }
      synced.push_back(std::move(entry));
    }
  }
  space.tabs = std::move(synced);
  RefreshRecentTabTitles(&space);
  EnforceSensitiveDomainAutoGuard(&space);
  for (const std::string& tid : new_sentinel_targets) {
    EnsureSentinelAttachedForTarget(tid);
  }
}

EgoShellHost::EgoShellHost(content::BrowserContext* browser_context,
                           ShellWindowOps window_ops)
    : browser_context_(browser_context),
      window_ops_(std::move(window_ops)),
      ui_task_runner_(content::GetUIThreadTaskRunner({})),
      io_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::WithBaseSyncPrimitives(),
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})),
      pipe_server_(std::make_unique<WinNamedPipeServer>()),
      sensitive_domains_(DefaultSensitiveDomains()),
      next_space_id_(
          (static_cast<int64_t>(base::GetCurrentProcId() % 90000u) + 1) *
              1000 +
          1) {}

EgoShellHost::~EgoShellHost() {
  Stop();
}

void EgoShellHost::SetHumanToken(std::string token) {
  human_token_digest_ = crypto::hash::Sha256(token);
}

void EgoShellHost::SetRequireHydration(bool required) {
  hydration_required_ = required;
  policy_hydrated_ = !required;
}

void EgoShellHost::SetStartPaused(bool paused, std::string reason) {
  agents_paused_ = paused;
  if (paused) {
    pause_reason_ = reason.empty() ? std::string("human_paused") : std::move(reason);
    if (pause_generation_ == 0) {
      pause_generation_ = 1;
    }
  } else {
    pause_reason_.clear();
  }
}

void EgoShellHost::SetInitialDefaultPolicy(std::string_view mode) {
  const std::string lower =
      base::ToLowerASCII(base::TrimWhitespaceASCII(mode, base::TRIM_ALL));
  if (lower == "full") {
    default_policy_mode_ = "full";
    default_policy_set_by_human_ = false;
  } else {
    // Unknown or explicit "guarded" fails closed to guarded.
    default_policy_mode_ = "guarded";
    default_policy_set_by_human_ = true;
  }
}

void EgoShellHost::SetInitialAutoGuardEnabled(bool enabled) {
  auto_guard_enabled_ = enabled;
}

void EgoShellHost::SetInitialRequireEphemeral(bool required) {
  require_ephemeral_ = required;
}

bool EgoShellHost::Start(const std::string& pipe_name) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  stopping_ = false;
  EnsureSentinelBridge();

  // `WinNamedPipeServer::Start` creates the initial pipe handle synchronously
  // and runs its own accept/read threads, forwarding incoming frames to the UI
  // task runner via `weak_factory_`.
  auto weak_self = weak_factory_.GetWeakPtr();
  const bool started = pipe_server_->Start(
      pipe_name,
      [ui_runner = ui_task_runner_, weak_self](
          WinNamedPipeServer::ClientId client_id,
          const std::string& json_frame) {
        ui_runner->PostTask(
            FROM_HERE,
            base::BindOnce(&EgoShellHost::HandleFrameOnUiThread, weak_self,
                           client_id, json_frame));
      },
      [ui_runner = ui_task_runner_, weak_self](
          WinNamedPipeServer::ClientId client_id) {
        ui_runner->PostTask(
            FROM_HERE,
            base::BindOnce(&EgoShellHost::HandleDisconnectOnUiThread, weak_self,
                           client_id));
      });
  return started;
}

void EgoShellHost::Stop() {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (stopping_) {
    return;
  }
  stopping_ = true;

  weak_factory_.InvalidateWeakPtrs();

  for (auto& [cid, bridge] : client_bridges_) {
    (void)cid;
    if (bridge) {
      bridge->DetachAll();
    }
  }
  client_bridges_.clear();
  if (dialog_sentinel_bridge_) {
    dialog_sentinel_bridge_->DetachAll();
    dialog_sentinel_bridge_.reset();
  }
  if (pipe_server_) {
    WinNamedPipeServer* raw_server = pipe_server_.get();
    io_task_runner_->PostTask(
        FROM_HERE,
        base::BindOnce(&WinNamedPipeServer::Stop, base::Unretained(raw_server)));
    io_task_runner_->DeleteSoon(FROM_HERE, std::move(pipe_server_));
  }
  for (auto& [id, space] : task_spaces_) {
    (void)id;
    space.profile_context = nullptr;
  }
  task_spaces_.clear();
  cdp_session_to_space_.clear();
  cdp_session_to_client_.clear();
  cdp_session_to_target_.clear();
  target_to_space_.clear();
  open_dialogs_by_target_.clear();
  pending_sentinel_attaches_.clear();
  pending_sentinel_dialog_handles_.clear();
  pending_sentinel_network_bodies_.clear();
  sentinel_network_enabled_sessions_.clear();
  sentinel_target_to_session_.clear();
  sentinel_session_to_target_.clear();
  client_selected_space_.clear();
  client_identities_.clear();
  connected_clients_.clear();
  browser_context_ = nullptr;
}

void EgoShellHost::HandleDisconnectOnUiThread(
    WinNamedPipeServer::ClientId client_id) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  connected_clients_.erase(client_id);
  client_identities_.erase(client_id);
  client_selected_space_.erase(client_id);
  if (auto bit = client_bridges_.find(client_id); bit != client_bridges_.end()) {
    if (bit->second) {
      bit->second->DetachAll();
    }
    client_bridges_.erase(bit);
  }
  for (auto it = cdp_session_to_client_.begin();
       it != cdp_session_to_client_.end();) {
    if (it->second == client_id) {
      cdp_session_to_space_.erase(it->first);
      cdp_session_to_target_.erase(it->first);
      it = cdp_session_to_client_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto it = pending_sentinel_dialog_handles_.begin();
       it != pending_sentinel_dialog_handles_.end();) {
    if (it->second.client_id == client_id) {
      it = pending_sentinel_dialog_handles_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto& [id, space] : task_spaces_) {
    if (space.last_client_id == client_id) {
      space.last_client_id = 0;
    }
    if (space.ownership != "agent") {
      continue;
    }
    bool still_held = false;
    for (WinNamedPipeServer::ClientId other_cid : connected_clients_) {
      if (auto sit = client_selected_space_.find(other_cid);
          sit != client_selected_space_.end() && sit->second == id) {
        still_held = true;
        break;
      }
      if (!space.owner_principal.empty() &&
          GetClientIdentity(other_cid).principal_id == space.owner_principal) {
        still_held = true;
        break;
      }
    }
    if (!still_held) {
      for (const auto& [sid, sid_space] : cdp_session_to_space_) {
        (void)sid;
        if (sid_space == id) {
          still_held = true;
          break;
        }
      }
    }
    if (!still_held) {
      bool has_open_dialog = false;
      for (const auto& tab : space.tabs) {
        if (!tab.target_id.empty() &&
            open_dialogs_by_target_.contains(tab.target_id)) {
          has_open_dialog = true;
          break;
        }
      }
      if (!has_open_dialog) {
        DetachSentinelsForSpace(&space);
      } else if (dialog_sentinel_bridge_) {
        for (const auto& tab : space.tabs) {
          if (tab.target_id.empty()) {
            continue;
          }
          if (auto sit = sentinel_target_to_session_.find(tab.target_id);
              sit != sentinel_target_to_session_.end() &&
              sentinel_network_enabled_sessions_.erase(sit->second) > 0) {
            const int net_id = next_sentinel_cdp_id_++;
            base::DictValue cmd;
            cmd.Set("id", net_id);
            cmd.Set("method", "Network.disable");
            cmd.Set("sessionId", sit->second);
            if (std::optional<std::string> json = base::WriteJson(cmd)) {
              dialog_sentinel_bridge_->SendRawCdpMessageView(*json);
            }
          }
        }
      }
      UpdateSpaceCapturers(&space, /*enabled=*/false);
    }
  }
}

EgoCdpBridge* EgoShellHost::GetOrCreateBridgeForClient(
    WinNamedPipeServer::ClientId client_id) {
  auto it = client_bridges_.find(client_id);
  if (it != client_bridges_.end()) {
    return it->second.get();
  }
  auto bridge = std::make_unique<EgoCdpBridge>(
      base::BindRepeating(&EgoShellHost::OnClientCdpMessage,
                          weak_factory_.GetWeakPtr(), client_id),
      base::BindRepeating(&EgoShellHost::OnClientCdpSendError,
                          weak_factory_.GetWeakPtr(), client_id),
      base::BindRepeating(
          [](base::WeakPtr<EgoShellHost> self,
             WinNamedPipeServer::ClientId cid,
             content::WebContents* web_contents,
             content::BrowserContext* browser_context) -> bool {
            return self ? self->CanClientAttach(cid, web_contents,
                                                browser_context)
                        : false;
          },
          weak_factory_.GetWeakPtr(), client_id),
      base::BindRepeating(
          [](base::WeakPtr<EgoShellHost> self,
             WinNamedPipeServer::ClientId cid,
             const std::string& session_id,
             const std::string& target_id) -> content::WebContents* {
            return self ? self->ResolveWebContentsForClientSession(
                              cid, session_id, target_id)
                        : nullptr;
          },
          weak_factory_.GetWeakPtr(), client_id),
      base::BindRepeating(
          [](base::WeakPtr<EgoShellHost> self,
             WinNamedPipeServer::ClientId cid,
             const GURL& url,
             bool is_webui) -> bool {
            return self ? self->CanClientAttachUrl(cid, url, is_webui) : false;
          },
          weak_factory_.GetWeakPtr(), client_id));
  bridge->AttachBrowserTarget();
  EgoCdpBridge* raw = bridge.get();
  client_bridges_.emplace(client_id, std::move(bridge));
  return raw;
}

void EgoShellHost::EnsureSentinelBridge() {
  if (dialog_sentinel_bridge_) {
    return;
  }
  dialog_sentinel_bridge_ = std::make_unique<EgoCdpBridge>(
      base::BindRepeating(&EgoShellHost::OnSentinelCdpMessage,
                          weak_factory_.GetWeakPtr()),
      base::BindRepeating(&EgoShellHost::OnSentinelCdpError,
                          weak_factory_.GetWeakPtr()),
      base::BindRepeating(
          [](base::WeakPtr<EgoShellHost> self,
             WinNamedPipeServer::ClientId cid,
             content::WebContents* web_contents,
             content::BrowserContext* browser_context) -> bool {
            return self ? self->CanClientAttach(cid, web_contents,
                                                browser_context)
                        : false;
          },
          weak_factory_.GetWeakPtr(),
          static_cast<WinNamedPipeServer::ClientId>(0)),
      EgoCdpBridge::ResolveWebContentsCallback(),
      base::BindRepeating(
          [](base::WeakPtr<EgoShellHost> self,
             WinNamedPipeServer::ClientId cid,
             const GURL& url,
             bool is_webui) -> bool {
            return self ? self->CanClientAttachUrl(cid, url, is_webui) : false;
          },
          weak_factory_.GetWeakPtr(),
          static_cast<WinNamedPipeServer::ClientId>(0)));
  dialog_sentinel_bridge_->AttachBrowserTarget();
}

void EgoShellHost::EnsureSentinelAttachedForTarget(
    const std::string& target_id) {
  if (stopping_ || target_id.empty()) {
    return;
  }
  if (sentinel_target_to_session_.contains(target_id)) {
    return;
  }
  for (const auto& [cmd_id, pending_tid] : pending_sentinel_attaches_) {
    (void)cmd_id;
    if (pending_tid == target_id) {
      return;
    }
  }
  EnsureSentinelBridge();
  const int cmd_id = next_sentinel_cdp_id_++;
  base::DictValue params;
  params.Set("targetId", target_id);
  params.Set("flatten", true);
  base::DictValue cmd;
  cmd.Set("id", cmd_id);
  cmd.Set("method", "Target.attachToTarget");
  cmd.Set("params", std::move(params));
  if (std::optional<std::string> json = base::WriteJson(cmd)) {
    pending_sentinel_attaches_[cmd_id] = target_id;
    dialog_sentinel_bridge_->SendRawCdpMessageView(*json);
  }
}

bool EgoShellHost::CanClientAttach(WinNamedPipeServer::ClientId client_id,
                                   content::WebContents* web_contents,
                                   content::BrowserContext* browser_context) {
  const bool is_sentinel = (client_id == 0);
  const ClientIdentity& client = GetClientIdentity(client_id);
  const bool is_human = (client.role == ClientRole::kHuman);

  if (!is_sentinel && !is_human && (!policy_hydrated_ || agents_paused_)) {
    return false;
  }

  if (web_contents) {
    content::WebContents* outer = web_contents->GetOutermostWebContents();
    TaskSpaceEntry* space = FindSpaceByWebContents(
        outer ? outer : web_contents, /*sync_if_missing=*/true);
    if (!space && outer && outer != web_contents) {
      space = FindSpaceByWebContents(web_contents, /*sync_if_missing=*/true);
    }
    if (!space || space->ownership != "agent" ||
        (!is_sentinel && !is_human && space->revoked_by_pause)) {
      return false;
    }
    if (!is_sentinel && !is_human &&
        space->owner_principal != client.principal_id) {
      return false;
    }
    if (space->ownership == "agent") {
      const GURL& committed = web_contents->GetLastCommittedURL();
      const GURL& visible = web_contents->GetVisibleURL();
      const std::string title = base::UTF16ToUTF8(web_contents->GetTitle());
      EnforceSensitiveDomainAutoGuard(
          space,
          committed.is_valid() && !committed.is_empty() ? committed.spec()
                                                        : visible.spec(),
          title);
      if (visible.is_valid() && visible != committed) {
        EnforceSensitiveDomainAutoGuard(space, visible.spec(), {});
      }
    }
    if (!is_sentinel && space->policy_mode == "guarded") {
      const GURL& committed = web_contents->GetLastCommittedURL();
      const GURL& visible = web_contents->GetVisibleURL();
      if (committed.SchemeIsFile() || visible.SchemeIsFile() ||
          IsFileUrl(committed.spec()) || IsFileUrl(visible.spec())) {
        return false;
      }
      if (!space->allow_chrome_settings &&
          (IsGuardedRestrictedUrl(committed.spec()) ||
           IsGuardedRestrictedUrl(visible.spec()))) {
        return false;
      }
    }
    return true;
  }
  if (!browser_context) {
    return false;
  }
  for (const auto& [id, space] : task_spaces_) {
    (void)id;
    if (space.ownership != "agent") {
      continue;
    }
    if (!is_sentinel && !is_human &&
        space.owner_principal != client.principal_id) {
      continue;
    }
    content::BrowserContext* space_ctx =
        space.profile_context ? space.profile_context.get()
                              : browser_context_.get();
    if (space_ctx == browser_context) {
      return true;
    }
  }
  return false;
}

bool EgoShellHost::CanClientAttachUrl(WinNamedPipeServer::ClientId client_id,
                                      const GURL& url,
                                      bool is_webui) {
  if (is_webui || url.SchemeIs("chrome") || url.SchemeIs("edge") ||
      url.SchemeIs("devtools") || url.SchemeIs("chrome-untrusted")) {
    return false;
  }
  if (url.SchemeIsFile() || IsFileUrl(url.spec())) {
    if (client_id == 0) {
      return true;
    }
    const ClientIdentity& client = GetClientIdentity(client_id);
    if (auto sit = client_selected_space_.find(client_id);
        sit != client_selected_space_.end()) {
      if (auto ts = task_spaces_.find(sit->second); ts != task_spaces_.end()) {
        if (ts->second.ownership == "agent" &&
            ts->second.policy_mode == "guarded") {
          return false;
        }
      }
    }
    for (const auto& [id, space] : task_spaces_) {
      (void)id;
      if (space.ownership != "agent" || space.policy_mode != "guarded") {
        continue;
      }
      for (const auto& tab : space.tabs) {
        if (!tab.web_contents) {
          continue;
        }
        if (tab.web_contents->GetLastCommittedURL() == url ||
            tab.web_contents->GetVisibleURL() == url) {
          return false;
        }
      }
      if (!client_selected_space_.contains(client_id) &&
          (client.role == ClientRole::kHuman ||
           space.owner_principal == client.principal_id)) {
        return false;
      }
    }
  }
  return true;
}

content::WebContents* EgoShellHost::ResolveWebContentsForClientSession(
    WinNamedPipeServer::ClientId client_id,
    const std::string& session_id,
    const std::string& target_id) {
  const ClientIdentity& client = GetClientIdentity(client_id);
  const bool is_human = (client.role == ClientRole::kHuman);

  if (!is_human && (!policy_hydrated_ || agents_paused_)) {
    return nullptr;
  }

  if (!session_id.empty()) {
    if (auto cit = cdp_session_to_client_.find(session_id);
        cit != cdp_session_to_client_.end() && cit->second != client_id &&
        !is_human) {
      return nullptr;
    }
    if (auto sit = cdp_session_to_space_.find(session_id);
        sit != cdp_session_to_space_.end()) {
      auto ts = task_spaces_.find(sit->second);
      if (ts == task_spaces_.end() || ts->second.ownership != "agent" ||
          (!is_human && ts->second.owner_principal != client.principal_id)) {
        return nullptr;
      }
    }
  }

  content::WebContents* wc = nullptr;
  if (!target_id.empty()) {
    wc = FindWebContentsByTargetId(target_id);
  }
  if (!wc && !session_id.empty()) {
    if (auto it = cdp_session_to_target_.find(session_id);
        it != cdp_session_to_target_.end()) {
      wc = FindWebContentsByTargetId(it->second);
    }
  }
  if (!wc) {
    return nullptr;
  }
  content::WebContents* outer = wc->GetOutermostWebContents();
  TaskSpaceEntry* space =
      FindSpaceByWebContents(outer ? outer : wc, /*sync_if_missing=*/true);
  if (!space && outer && outer != wc) {
    space = FindSpaceByWebContents(wc, /*sync_if_missing=*/true);
  }
  if (!space || space->ownership != "agent" ||
      (!is_human && space->owner_principal != client.principal_id)) {
    return nullptr;
  }
  return wc;
}

void EgoShellHost::DispatchCdpFromClient(
    WinNamedPipeServer::ClientId client_id,
    std::string_view cdp_payload,
    std::optional<int64_t> explicit_space_id) {
  std::optional<base::DictValue> cdp_dict =
      base::JSONReader::ReadDict(cdp_payload, base::JSON_PARSE_RFC);
  if (!cdp_dict.has_value()) {
    OnCdpSendErrorForClient(client_id, "CDP message must be a JSON object",
                            ipc::kErrInvalidArgument);
    return;
  }

  const std::string* method_ptr = cdp_dict->FindString("method");
  const std::string* session_ptr = cdp_dict->FindString("sessionId");
  const std::string session_key = session_ptr ? *session_ptr : std::string();
  const ClientIdentity& client = GetClientIdentity(client_id);
  const bool is_human = (client.role == ClientRole::kHuman);

  if (IsAgentGateBlocked(client_id, nullptr, /*is_cdp=*/true)) {
    return;
  }

  if (method_ptr && *method_ptr == "Browser.close" && session_key.empty()) {
    if (!is_human) {
      for (const auto& [id, space] : task_spaces_) {
        (void)id;
        if (space.created_by == "user" ||
            (!space.owner_principal.empty() &&
             space.owner_principal != client.principal_id) ||
            (space.ownership == "agentDelegatedToUser" &&
             IsHumanControlReason(space.hand_off_reason))) {
          OnCdpSendErrorForClient(
              client_id,
              "EGO_POLICY_BLOCKED: Browser.close is blocked while user, "
              "revoked, or other-principal task spaces exist",
              ipc::kErrPolicyBlocked);
          return;
        }
      }
    }
    if (window_ops_.on_browser_close) {
      window_ops_.on_browser_close.Run();
    }
    EgoCdpBridge* bridge = GetOrCreateBridgeForClient(client_id);
    if (!bridge) {
      OnCdpSendErrorForClient(client_id, "CDP bridge is unavailable",
                              ipc::kErrCdpChannelUnavailable);
      return;
    }
    bridge->SendRawCdpMessageView(cdp_payload);
    return;
  }

  TaskSpaceEntry* explicit_space = nullptr;
  if (explicit_space_id.has_value()) {
    auto it = task_spaces_.find(*explicit_space_id);
    if (it == task_spaces_.end()) {
      OnCdpSendErrorForClient(client_id, "Task space not found",
                              ipc::kErrTaskSpaceNotFound);
      return;
    }
    explicit_space = &it->second;
  }

  TaskSpaceEntry* selected_space = nullptr;
  if (auto cit = client_selected_space_.find(client_id);
      cit != client_selected_space_.end()) {
    if (auto it = task_spaces_.find(cit->second); it != task_spaces_.end()) {
      selected_space = &it->second;
    }
  }

  TaskSpaceEntry* session_space = nullptr;
  if (!session_key.empty()) {
    if (auto cit = cdp_session_to_client_.find(session_key);
        cit != cdp_session_to_client_.end() && cit->second != client_id) {
      OnCdpSendErrorForClient(client_id,
                              "CDP session belongs to another client",
                              ipc::kErrCdpSendFailed);
      return;
    }
    if (auto sit = cdp_session_to_space_.find(session_key);
        sit != cdp_session_to_space_.end()) {
      auto it = task_spaces_.find(sit->second);
      if (it == task_spaces_.end()) {
        OnCdpSendErrorForClient(client_id,
                                "CDP session task space is no longer active",
                                ipc::kErrTaskSpaceNotFound);
        return;
      }
      session_space = &it->second;
    }
  }

  TaskSpaceEntry* param_target_space = nullptr;
  const base::DictValue* cdp_params = cdp_dict->FindDict("params");
  if (cdp_params) {
    if (const std::string* tid = cdp_params->FindString("targetId");
        tid && !tid->empty()) {
      param_target_space = FindSpaceByTargetId(*tid);
      if (scoped_refptr<content::DevToolsAgentHost> host =
              content::DevToolsAgentHost::GetForId(*tid)) {
        if (content::WebContents* wc = host->GetWebContents()) {
          content::WebContents* outer = wc->GetOutermostWebContents();
          TaskSpaceEntry* host_space = FindSpaceByWebContents(
              outer ? outer : wc, /*sync_if_missing=*/true);
          if (!host_space && outer && outer != wc) {
            host_space = FindSpaceByWebContents(wc, /*sync_if_missing=*/true);
          }
          if (!host_space) {
            OnCdpSendErrorForClient(
                client_id,
                "Target does not belong to an agent-owned task space",
                ipc::kErrTaskSpaceUnavailable);
            return;
          }
          param_target_space = host_space;
        } else if (host->GetType() == content::DevToolsAgentHost::kTypeBrowser ||
                   host->GetType() == content::DevToolsAgentHost::kTypeTab ||
                   host->GetType() == content::DevToolsAgentHost::kTypePage) {
          OnCdpSendErrorForClient(
              client_id,
              "Target does not belong to an agent-owned task space",
              ipc::kErrTaskSpaceUnavailable);
          return;
        }
      }
    }
  }

  TaskSpaceEntry* target_space = explicit_space;
  if (!target_space) {
    target_space = selected_space;
  }
  if (!target_space) {
    target_space = session_space;
  }
  if (!target_space) {
    target_space = param_target_space;
  }

  if (target_space) {
    if ((session_space && session_space != target_space) ||
        (param_target_space && param_target_space != target_space)) {
      OnCdpSendErrorForClient(
          client_id,
          "CDP session or targetId does not belong to selected task space",
          ipc::kErrCdpSendFailed);
      return;
    }
    if (cdp_params) {
      if (const std::string* bc_id = cdp_params->FindString("browserContextId");
          bc_id && !bc_id->empty()) {
        content::BrowserContext* space_ctx =
            target_space->profile_context ? target_space->profile_context.get()
                                          : browser_context_.get();
        if (space_ctx && *bc_id != space_ctx->UniqueId()) {
          OnCdpSendErrorForClient(
              client_id,
              "browserContextId does not belong to selected task space",
              ipc::kErrCdpSendFailed);
          return;
        }
      }
    }
    if (!AuthorizeSpace(client_id, nullptr, target_space, SpaceOp::kCdp,
                        /*is_cdp=*/true)) {
      return;
    }
    // Enforce native sensitive-domain auto-guard BEFORE any CDP action,
    // including target URLs, background tabs, and navigate/createTarget URLs.
    EnforceSensitiveDomainAutoGuard(target_space);
    if (cdp_params) {
      if (const std::string* req_url = cdp_params->FindString("url");
          req_url && !req_url->empty()) {
        EnforceSensitiveDomainAutoGuard(target_space, *req_url, {});
      }
      if (const std::string* tid = cdp_params->FindString("targetId");
          tid && !tid->empty()) {
        if (content::WebContents* wc = FindWebContentsByTargetId(*tid)) {
          const GURL& committed = wc->GetLastCommittedURL();
          const GURL& visible = wc->GetVisibleURL();
          EnforceSensitiveDomainAutoGuard(
              target_space, committed.is_valid() ? committed.spec() : std::string(),
              base::UTF16ToUTF8(wc->GetTitle()));
          if (visible.is_valid()) {
            EnforceSensitiveDomainAutoGuard(target_space, visible.spec(), {});
          }
        }
      }
    }
    if (method_ptr &&
        !CheckGuardedPolicyForCdp(client_id, target_space, *method_ptr,
                                  *cdp_dict, session_key)) {
      return;
    }
    target_space->last_client_id = client_id;
    RenewLease(target_space);
    // An SDK process may reconnect to an existing task without claiming it
    // again. Re-establish visibility only after this agent has been authorized.
    if (!is_human && target_space->ownership == "agent" &&
        !target_space->capturers_enabled) {
      UpdateSpaceCapturers(target_space, /*enabled=*/true);
    }
  } else {
    OnCdpSendErrorForClient(client_id, "No task space selected",
                            ipc::kErrTaskSpaceNotSelected);
    return;
  }

  // Page methods in the public SDK activate a tab before addressing it.
  // DevTools also restores that tab's *window* on Windows. For agent-only
  // windows, select the tab in its own strip after the same authorization,
  // target ownership and policy checks as every other CDP action.
  if (!is_human && method_ptr && *method_ptr == "Target.activateTarget" &&
      session_key.empty() && param_target_space == target_space &&
      cdp_params && window_ops_.select_background_tab) {
    const auto* tid = cdp_params->FindString("targetId");
    const auto* id = cdp_dict->Find("id");
    if (tid && id && id->is_int()) {
      auto* wc = FindWebContentsByTargetId(*tid);
      if (wc) {
        const auto selected =
            window_ops_.select_background_tab.Run(target_space->id, wc);
        if (selected.has_value()) {
          base::DictValue response;
          response.Set("id", id->Clone());
          if (*selected) {
            response.Set("result", base::DictValue());
          } else {
            base::DictValue error;
            error.Set("code", -32000);
            error.Set("message", "Background tab is unavailable or in use");
            response.Set("error", std::move(error));
          }
          if (const auto json = base::WriteJson(response)) {
            SendTaggedCdpToClient(client_id, *json);
          }
          return;
        }
      }
    }
  }

  std::string rewritten_payload;
  std::string_view effective_payload = cdp_payload;
  if (target_space && session_key.empty() && method_ptr) {
    content::BrowserContext* space_ctx =
        target_space->profile_context ? target_space->profile_context.get()
                                      : browser_context_.get();
    const std::string* existing_bc =
        cdp_params ? cdp_params->FindString("browserContextId") : nullptr;
    const bool bc_omitted = !existing_bc || existing_bc->empty();
    if (bc_omitted && space_ctx != nullptr) {
      if (*method_ptr == "Target.createTarget" &&
          space_ctx != browser_context_.get()) {
        const std::string* target_url =
            cdp_params ? cdp_params->FindString("url") : nullptr;
        const TabEntry* tab = CreateShellTabLocked(
            target_space, target_url ? *target_url : std::string("about:blank"));
        if (!tab || tab->target_id.empty()) {
          OnCdpSendErrorForClient(client_id,
                                  "Failed to create target in task space",
                                  ipc::kErrWebContentsUnavailable);
          return;
        }
        base::DictValue reply;
        if (const base::Value* orig_id = cdp_dict->Find("id")) {
          reply.Set("id", orig_id->Clone());
        }
        base::DictValue res;
        res.Set("targetId", tab->target_id);
        reply.Set("result", std::move(res));
        if (std::optional<std::string> json = base::WriteJson(reply)) {
          SendTaggedCdpToClient(client_id, *json);
        }
        return;
      }
      if (*method_ptr == "Target.createTarget" ||
          *method_ptr == "Storage.getCookies" ||
          *method_ptr == "Storage.setCookies" ||
          *method_ptr == "Storage.clearCookies") {
        if (*method_ptr != "Target.createTarget" &&
            space_ctx != browser_context_.get()) {
          std::string space_sid;
          for (const auto& [sid, sid_space] : cdp_session_to_space_) {
            if (sid_space != target_space->id) {
              continue;
            }
            if (auto cit = cdp_session_to_client_.find(sid);
                cit != cdp_session_to_client_.end() &&
                cit->second == client_id) {
              space_sid = sid;
              break;
            }
          }
          if (!space_sid.empty()) {
            base::DictValue cloned = cdp_dict->Clone();
            cloned.Set("sessionId", space_sid);
            if (std::optional<std::string> json = base::WriteJson(cloned)) {
              rewritten_payload = std::move(*json);
              effective_payload = rewritten_payload;
            }
          }
        }
        if (effective_payload.data() == cdp_payload.data()) {
          base::DictValue cloned = cdp_dict->Clone();
          base::DictValue* p = cloned.EnsureDict("params");
          p->Set("browserContextId", space_ctx->UniqueId());
          if (std::optional<std::string> json = base::WriteJson(cloned)) {
            rewritten_payload = std::move(*json);
            effective_payload = rewritten_payload;
          }
        }
      }
    }
  }

  if (!session_key.empty()) {
    cdp_session_to_client_[session_key] = client_id;
    if (target_space) {
      cdp_session_to_space_[session_key] = target_space->id;
    }
  }

  std::string session_target_id;
  if (!session_key.empty()) {
    if (auto tit = cdp_session_to_target_.find(session_key);
        tit != cdp_session_to_target_.end()) {
      session_target_id = tit->second;
    }
  }

  if (method_ptr && *method_ptr == "Page.handleJavaScriptDialog" &&
      !session_target_id.empty()) {
    if (auto dit = open_dialogs_by_target_.find(session_target_id);
        dit != open_dialogs_by_target_.end() &&
        dit->second.opened_by_client_id != client_id) {
      if (auto sit = sentinel_target_to_session_.find(session_target_id);
          sit != sentinel_target_to_session_.end()) {
        EnsureSentinelBridge();
        const int sentinel_cmd_id = next_sentinel_cdp_id_++;
        PendingSentinelDialogHandle handle;
        handle.client_id = client_id;
        if (const base::Value* orig_id = cdp_dict->Find("id")) {
          handle.original_id = orig_id->Clone();
        }
        handle.client_session_id = session_key;
        handle.target_id = session_target_id;

        base::DictValue fwd;
        fwd.Set("id", sentinel_cmd_id);
        fwd.Set("method", "Page.handleJavaScriptDialog");
        fwd.Set("sessionId", sit->second);
        if (cdp_params) {
          fwd.Set("params", cdp_params->Clone());
        }
        if (std::optional<std::string> fwd_json = base::WriteJson(fwd)) {
          pending_sentinel_dialog_handles_.emplace(sentinel_cmd_id,
                                                   std::move(handle));
          dialog_sentinel_bridge_->SendRawCdpMessageView(*fwd_json);
          return;
        }
      }
    }
  }

  EgoCdpBridge* bridge = GetOrCreateBridgeForClient(client_id);
  if (!bridge) {
    OnCdpSendErrorForClient(client_id, "CDP bridge is unavailable",
                            ipc::kErrCdpChannelUnavailable);
    return;
  }
  bridge->SendRawCdpMessageView(effective_payload);

  if (method_ptr && *method_ptr == "Page.enable" && !session_target_id.empty()) {
    EnsureSentinelAttachedForTarget(session_target_id);
    if (auto dit = open_dialogs_by_target_.find(session_target_id);
        dit != open_dialogs_by_target_.end()) {
      base::DictValue evt;
      evt.Set("method", "Page.javascriptDialogOpening");
      evt.Set("sessionId", session_key);
      evt.Set("params", dit->second.params.Clone());
      if (std::optional<std::string> evt_json = base::WriteJson(evt)) {
        SendTaggedCdpToClient(client_id, *evt_json);
      }
    }
  }
}

void EgoShellHost::HandleFrameOnUiThread(
    WinNamedPipeServer::ClientId client_id,
    const std::string& json_frame) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (stopping_) {
    return;
  }
  connected_clients_.insert(client_id);

  // Binary fast-path for high-frequency CDP traffic (`0x01` + raw CDP JSON).
  if (!json_frame.empty() &&
      static_cast<uint8_t>(json_frame[0]) == ipc::kFastTagCdp) {
    DispatchCdpFromClient(client_id, std::string_view(json_frame).substr(1),
                          std::nullopt);
    return;
  }

  std::optional<base::DictValue> root =
      base::JSONReader::ReadDict(json_frame, base::JSON_PARSE_RFC);
  if (!root.has_value()) {
    SendError(client_id, nullptr, "Invalid JSON request frame",
              ipc::kErrInvalidResultPayload);
    return;
  }

  const std::string* method = root->FindString(ipc::kKeyMethod);
  if (!method || method->empty()) {
    return;
  }

  const base::Value* id_value = root->Find(ipc::kKeyId);
  base::DictValue empty_params;
  const base::DictValue* params_ptr = root->FindDict(ipc::kKeyParams);
  const base::DictValue& params = params_ptr ? *params_ptr : empty_params;

  DispatchRpc(client_id, id_value, *method, params);
}

void EgoShellHost::DispatchRpc(WinNamedPipeServer::ClientId client_id,
                               const base::Value* id_value,
                               const std::string& method,
                               const base::DictValue& params) {
  if (method == ipc::kMethodSendCdpMessage) {
    const std::string* cdp_msg = params.FindString(ipc::kKeyMessage);
    if (!cdp_msg || cdp_msg->empty()) {
      OnCdpSendErrorForClient(client_id, "CDP message must be a non-empty string",
                              ipc::kErrInvalidArgument);
      return;
    }
    DispatchCdpFromClient(client_id, *cdp_msg, params.FindInt("taskSpaceId"));
    return;
  }

  // Gate agent mutations/actions/navigation when unhydrated or globally paused.
  // Read-only discovery and human-role control remain permitted.
  {
    const bool is_read_only_allowed =
        (method == ipc::kMethodHello ||
         method == ipc::kMethodGetBrowserVersion ||
         method == ipc::kMethodListProfiles ||
         method == ipc::kMethodListTaskSpaces ||
         method == ipc::kMethodGetHostPolicyState);
    const bool is_human_only_control =
        (method == ipc::kMethodSetDefaultPolicy ||
         method == ipc::kMethodSetPauseState ||
         method == ipc::kMethodSetAutoGuardPolicy ||
         method == ipc::kMethodHydratePolicyState);
    const bool is_agent_revoke_while_paused =
        (method == ipc::kMethodRevokeSpace && policy_hydrated_ &&
         agents_paused_ && !params.FindBool("all").value_or(false));
    if (!is_read_only_allowed && !is_human_only_control &&
        !is_agent_revoke_while_paused &&
        IsAgentGateBlocked(client_id, id_value, /*is_cdp=*/false)) {
      return;
    }
  }

  if (method == ipc::kMethodHello) {
    const std::string* role_param = params.FindString("role");
    const std::string role_str =
        (role_param && !role_param->empty()) ? *role_param : std::string("agent");
    if (role_str != "agent" && role_str != "human") {
      SendError(client_id, id_value, "role must be \"agent\" or \"human\"",
                ipc::kErrInvalidArgument);
      return;
    }

    ClientIdentity identity;
    if (role_str == "human") {
      // The launcher opts into authenticated policy hydration. A missing
      // launch secret must never downgrade that mode to legacy local control.
      if (hydration_required_ && !human_token_digest_) {
        SendError(client_id, id_value, "Human control token is not configured",
                  ipc::kErrPolicyBlocked);
        return;
      }
      if (human_token_digest_) {
        const std::string* token_param = params.FindString("humanToken");
        if (!token_param || token_param->empty() ||
            !crypto::SecureMemEqual(crypto::hash::Sha256(*token_param),
                                    *human_token_digest_)) {
          SendError(client_id, id_value, "Invalid human control token",
                    ipc::kErrPolicyBlocked);
          return;
        }
      }
      identity.role = ClientRole::kHuman;
      identity.watch_pause = params.FindBool("watchPause").value_or(false);
    } else {
      identity.role = ClientRole::kAgent;
    }

    const std::string* agent_id = params.FindString("agentId");
    const std::string* agent_label = params.FindString("agentLabel");
    if (agent_id && !agent_id->empty()) {
      identity.principal_id = *agent_id;
    } else {
      identity.principal_id =
          (identity.role == ClientRole::kHuman) ? "human" : "default";
    }
    identity.label = (agent_label && !agent_label->empty())
                         ? *agent_label
                         : identity.principal_id;
    client_identities_[client_id] = identity;

    const bool ephemeral_supported =
        static_cast<bool>(window_ops_.create_ephemeral_profile);
    base::DictValue res;
    res.Set("ok", true);
    res.Set("protocolVersion", static_cast<int>(ipc::kProtocolVersion));
    res.Set("capabilities", BuildCapabilitiesList(ephemeral_supported));
    res.Set("principalId", identity.principal_id);
    res.Set("role",
            identity.role == ClientRole::kHuman ? "human" : "agent");
    res.Set("defaultPolicy", default_policy_mode_);
    res.Set("paused", agents_paused_);
    res.Set("pauseReason", pause_reason_);
    res.Set("pauseGeneration", static_cast<double>(pause_generation_));
    res.Set("hydrated", policy_hydrated_);
    res.Set("hydrationRequired", hydration_required_);
    res.Set("autoGuardEnabled", auto_guard_enabled_);
    res.Set("requireEphemeral", require_ephemeral_);
    res.Set("ephemeralSupported", ephemeral_supported);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodGetHostPolicyState) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    SendResult(client_id, id_value,
               base::Value(BuildHostPolicyStateDict(is_human)));
    return;
  }

  if (method == ipc::kMethodSetPauseState) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    if (client.role != ClientRole::kHuman) {
      SendError(client_id, id_value,
                "Only human role may update pause state",
                ipc::kErrPolicyBlocked);
      return;
    }
    const base::Value* paused_val = params.Find("paused");
    if (!paused_val || !paused_val->is_bool()) {
      SendError(client_id, id_value, "paused must be a boolean",
                ipc::kErrInvalidArgument);
      return;
    }
    std::string reason;
    if (const base::Value* reason_val = params.Find("reason")) {
      if (!reason_val->is_string()) {
        SendError(client_id, id_value, "reason must be a string",
                  ipc::kErrInvalidArgument);
        return;
      }
      reason = reason_val->GetString();
    }
    base::ListValue revoked_ids;
    if (paused_val->GetBool()) {
      for (int64_t id : PauseAllAgentSpaces(reason)) {
        revoked_ids.Append(static_cast<int>(id));
      }
    } else {
      // Explicit human resume clears the global pause gate ONLY.
      // Previously revoked spaces keep `revoked_by_pause = true` and
      // `default_policy_mode_` is intentionally left untouched.
      agents_paused_ = false;
      pause_reason_.clear();
    }
    NotifyPauseObservers();
    base::DictValue res;
    res.Set("ok", true);
    res.Set("paused", agents_paused_);
    res.Set("pauseReason", pause_reason_);
    res.Set("pauseGeneration", static_cast<double>(pause_generation_));
    res.Set("revokedIds", std::move(revoked_ids));
    res.Set("failed", base::ListValue());
    res.Set("defaultPolicy", default_policy_mode_);
    res.Set("hydrated", policy_hydrated_);
    res.Set("hydrationRequired", hydration_required_);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodSetAutoGuardPolicy) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    if (client.role != ClientRole::kHuman) {
      SendError(client_id, id_value,
                "Only human role may update auto-guard policy",
                ipc::kErrPolicyBlocked);
      return;
    }
    std::optional<bool> next_enabled;
    if (const base::Value* enabled_val = params.Find("autoGuardEnabled")) {
      if (!enabled_val->is_bool()) {
        SendError(client_id, id_value, "autoGuardEnabled must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      next_enabled = enabled_val->GetBool();
    }
    std::optional<std::vector<std::string>> next_domains;
    if (const base::Value* domains_val = params.Find("sensitiveDomains")) {
      if (!domains_val->is_list()) {
        SendError(client_id, id_value,
                  "sensitiveDomains must be an array of strings",
                  ipc::kErrInvalidArgument);
        return;
      }
      std::vector<std::string> normalized;
      if (!NormalizeSensitiveDomainsList(domains_val->GetList(), &normalized)) {
        SendError(client_id, id_value,
                  "sensitiveDomains must contain only strings",
                  ipc::kErrInvalidArgument);
        return;
      }
      next_domains = std::move(normalized);
    }
    std::optional<bool> next_require_ephemeral;
    if (const base::Value* req_eph_val = params.Find("requireEphemeral")) {
      if (!req_eph_val->is_bool()) {
        SendError(client_id, id_value, "requireEphemeral must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      if (req_eph_val->GetBool() && !window_ops_.create_ephemeral_profile) {
        SendError(client_id, id_value,
                  "Ephemeral profile isolation is not supported by this host",
                  ipc::kErrOperationFailed);
        return;
      }
      next_require_ephemeral = req_eph_val->GetBool();
    }
    if (next_enabled.has_value()) {
      auto_guard_enabled_ = *next_enabled;
    }
    if (next_domains.has_value()) {
      sensitive_domains_ = std::move(*next_domains);
    }
    if (next_require_ephemeral.has_value()) {
      require_ephemeral_ = *next_require_ephemeral;
    }
    base::ListValue auto_guarded_ids;
    for (int64_t id : SweepAutoGuardAcrossAgentSpaces()) {
      auto_guarded_ids.Append(static_cast<int>(id));
    }
    base::ListValue domains_out;
    for (const std::string& d : sensitive_domains_) {
      domains_out.Append(d);
    }
    base::DictValue res;
    res.Set("ok", true);
    res.Set("autoGuardEnabled", auto_guard_enabled_);
    res.Set("requireEphemeral", require_ephemeral_);
    res.Set("ephemeralSupported",
            static_cast<bool>(window_ops_.create_ephemeral_profile));
    res.Set("sensitiveDomains", std::move(domains_out));
    res.Set("autoGuardedIds", std::move(auto_guarded_ids));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodHydratePolicyState) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    if (client.role != ClientRole::kHuman) {
      SendError(client_id, id_value,
                "Only human role may hydrate host policy state",
                ipc::kErrPolicyBlocked);
      return;
    }
    // Validate every provided field BEFORE mutating state so invalid payloads
    // fail closed with `policy_hydrated_` untouched.
    std::optional<bool> next_paused;
    if (const base::Value* paused_val = params.Find("paused")) {
      if (!paused_val->is_bool()) {
        SendError(client_id, id_value, "paused must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      next_paused = paused_val->GetBool();
    }
    std::string next_pause_reason;
    if (const base::Value* reason_val = params.Find("pauseReason")) {
      if (!reason_val->is_string()) {
        SendError(client_id, id_value, "pauseReason must be a string",
                  ipc::kErrInvalidArgument);
        return;
      }
      next_pause_reason = reason_val->GetString();
    }
    std::optional<std::string> next_default_policy;
    if (const base::Value* pol_val = params.Find("defaultPolicy")) {
      if (!pol_val->is_string() ||
          (pol_val->GetString() != "full" &&
           pol_val->GetString() != "guarded")) {
        SendError(client_id, id_value,
                  "defaultPolicy must be \"full\" or \"guarded\"",
                  ipc::kErrInvalidArgument);
        return;
      }
      next_default_policy = pol_val->GetString();
    }
    std::optional<bool> next_auto_guard;
    if (const base::Value* ag_val = params.Find("autoGuardEnabled")) {
      if (!ag_val->is_bool()) {
        SendError(client_id, id_value, "autoGuardEnabled must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      next_auto_guard = ag_val->GetBool();
    }
    std::optional<std::vector<std::string>> next_domains;
    if (const base::Value* domains_val = params.Find("sensitiveDomains")) {
      if (!domains_val->is_list()) {
        SendError(client_id, id_value,
                  "sensitiveDomains must be an array of strings",
                  ipc::kErrInvalidArgument);
        return;
      }
      std::vector<std::string> normalized;
      if (!NormalizeSensitiveDomainsList(domains_val->GetList(), &normalized)) {
        SendError(client_id, id_value,
                  "sensitiveDomains must contain only strings",
                  ipc::kErrInvalidArgument);
        return;
      }
      next_domains = std::move(normalized);
    }
    std::optional<bool> next_require_ephemeral;
    if (const base::Value* req_eph_val = params.Find("requireEphemeral")) {
      if (!req_eph_val->is_bool()) {
        SendError(client_id, id_value, "requireEphemeral must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      if (req_eph_val->GetBool() && !window_ops_.create_ephemeral_profile) {
        SendError(client_id, id_value,
                  "Ephemeral profile isolation is not supported by this host",
                  ipc::kErrOperationFailed);
        return;
      }
      next_require_ephemeral = req_eph_val->GetBool();
    }

    if (next_default_policy.has_value()) {
      default_policy_mode_ = *next_default_policy;
      default_policy_set_by_human_ = (*next_default_policy == "guarded");
    }
    if (next_auto_guard.has_value()) {
      auto_guard_enabled_ = *next_auto_guard;
    }
    if (next_domains.has_value()) {
      sensitive_domains_ = std::move(*next_domains);
    }
    if (next_require_ephemeral.has_value()) {
      require_ephemeral_ = *next_require_ephemeral;
    }

    base::ListValue revoked_ids;
    if (next_paused.has_value()) {
      if (*next_paused) {
        for (int64_t id : PauseAllAgentSpaces(next_pause_reason)) {
          revoked_ids.Append(static_cast<int>(id));
        }
      } else {
        agents_paused_ = false;
        pause_reason_.clear();
      }
    }

    base::ListValue auto_guarded_ids;
    for (int64_t id : SweepAutoGuardAcrossAgentSpaces()) {
      auto_guarded_ids.Append(static_cast<int>(id));
    }

    policy_hydrated_ = true;

    if (next_paused.has_value()) {
      NotifyPauseObservers();
    }
    base::DictValue res = BuildHostPolicyStateDict(/*include_sensitive_domains=*/true);
    res.Set("revokedIds", std::move(revoked_ids));
    res.Set("autoGuardedIds", std::move(auto_guarded_ids));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodSetDefaultPolicy) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    if (client.role != ClientRole::kHuman) {
      SendError(client_id, id_value,
                "Only human role may update defaultPolicy",
                ipc::kErrPolicyBlocked);
      return;
    }
    const std::string* mode = params.FindString("policyMode");
    if (!mode) {
      mode = params.FindString("mode");
    }
    if (!mode || (*mode != "full" && *mode != "guarded")) {
      SendError(client_id, id_value,
                "policyMode must be \"full\" or \"guarded\"",
                ipc::kErrInvalidArgument);
      return;
    }
    default_policy_mode_ = *mode;
    default_policy_set_by_human_ = (*mode == "guarded");
    base::DictValue res;
    res.Set("ok", true);
    res.Set("defaultPolicy", default_policy_mode_);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodOpenUserWindow) {
    if (GetClientIdentity(client_id).role != ClientRole::kHuman) {
      SendError(client_id, id_value, "Only human role may open user windows",
                ipc::kErrPolicyBlocked);
      return;
    }
    const std::string* requested_profile = params.FindString("profileId");
    const std::string resolved_profile_id =
        (requested_profile && !requested_profile->empty()) ? *requested_profile
                                                           : "Default";
    content::BrowserContext* target_ctx = browser_context_.get();
    if (window_ops_.resolve_profile) {
      target_ctx = window_ops_.resolve_profile.Run(resolved_profile_id);
      if (!target_ctx) {
        SendError(client_id, id_value,
                  "Profile not found: " + resolved_profile_id,
                  ipc::kErrProfileNotFound);
        return;
      }
    } else if (requested_profile && *requested_profile != "Default") {
      SendError(client_id, id_value,
                "Profile not found: " + *requested_profile,
                ipc::kErrProfileNotFound);
      return;
    }
    const std::string* url_param = params.FindString("url");
    GURL target_url("about:blank");
    if (url_param && !url_param->empty()) {
      target_url = GURL(*url_param);
      if (!target_url.is_valid()) {
        SendError(client_id, id_value, "Invalid url for openUserWindow",
                  ipc::kErrInvalidArgument);
        return;
      }
    }
    if (!window_ops_.open_user_window) {
      SendError(client_id, id_value,
                "openUserWindow is not supported by this host",
                ipc::kErrOperationFailed);
      return;
    }
    if (!window_ops_.open_user_window.Run(target_ctx, target_url)) {
      SendError(client_id, id_value, "Failed to open user window",
                ipc::kErrOperationFailed);
      return;
    }
    base::DictValue res;
    res.Set("ok", true);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodGetBrowserVersion) {
    base::DictValue res;
    res.Set("currentVersion", window_ops_.browser_version.empty()
                                  ? std::string("0.2.0-myego-content-shell")
                                  : window_ops_.browser_version);
    res.Set("updateAvailable", false);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodListProfiles) {
    base::ListValue profiles;
    if (window_ops_.list_profiles) {
      profiles = window_ops_.list_profiles.Run();
    }
    if (profiles.empty()) {
      base::DictValue def;
      def.Set("id", "Default");
      def.Set("name", "Default");
      def.Set("isDefault", true);
      profiles.Append(std::move(def));
    }

    base::DictValue res;
    res.Set("profiles", std::move(profiles));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodListTaskSpaces) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    base::ListValue list;
    for (auto& [id, space] : task_spaces_) {
      (void)id;
      SyncTabsFromEmbedder(&space);
      PruneDeadTabs(&space);
      RefreshRecentTabTitles(&space);
      const bool is_own =
          is_human || (!space.owner_principal.empty() &&
                       space.owner_principal == client.principal_id);
      base::DictValue item;
      item.Set("id", static_cast<int>(space.id));
      item.Set("isOwnSpace", is_own);
      item.Set("profileId", space.profile_id);
      item.Set("profileName",
               space.profile_name.empty() ? space.profile_id : space.profile_name);
      item.Set("ownership", space.ownership);
      item.Set("createdBy", space.created_by);
      item.Set("policyMode", space.policy_mode);
      item.Set("state", space.state);
      item.Set("windowMode", space.window_mode);
      item.Set("isolation",
               space.is_ephemeral_profile ? "ephemeral" : "shared");
      if (is_own) {
        item.Set("taskId", space.task_id);
        item.Set("name", space.name);
        if (!space.owner_principal.empty()) {
          item.Set("ownerPrincipal", space.owner_principal);
        }
        if (!space.owner_label.empty()) {
          item.Set("ownerLabel", space.owner_label);
        }
        if (!space.user_control_reason.empty()) {
          item.Set("userControlReason", space.user_control_reason);
        }
        item.Set("revoked", space.revoked_by_pause);
        item.Set("revokedByPause", space.revoked_by_pause);
        item.Set("autoGuarded", space.auto_guarded);
        if (!space.sensitive_match.empty()) {
          item.Set("sensitiveMatch", space.sensitive_match);
        }
        base::ListValue recent_titles;
        for (const std::string& title : space.recent_tab_titles) {
          recent_titles.Append(title);
        }
        item.Set("recentTabTitles", std::move(recent_titles));
      } else {
        item.Set("taskId", "redacted-" + std::to_string(space.id));
        item.Set("name", space.created_by == "user"
                             ? ("User Window " + std::to_string(space.id))
                             : ("Agent Space #" + std::to_string(space.id)));
        item.Set("recentTabTitles", base::ListValue());
      }
      item.Set("tabCount", static_cast<int>(space.tabs.size()));
      list.Append(std::move(item));
    }
    base::DictValue res;
    res.Set("taskSpaces", std::move(list));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodCreateTaskSpace) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    const std::string* name = params.FindString("name");
    if (!name || name->empty()) {
      SendError(client_id, id_value, "name is required",
                ipc::kErrInvalidArgument);
      return;
    }
    std::optional<std::string> requested_isolation;
    if (const base::Value* isolation_val = params.Find("isolation")) {
      if (!isolation_val->is_string() ||
          (isolation_val->GetString() != "shared" &&
           isolation_val->GetString() != "ephemeral")) {
        SendError(client_id, id_value,
                  "isolation must be \"shared\" or \"ephemeral\"",
                  ipc::kErrInvalidArgument);
        return;
      }
      requested_isolation = isolation_val->GetString();
    }
    std::optional<bool> requested_ephemeral;
    if (const base::Value* eph_val = params.Find("ephemeral")) {
      if (!eph_val->is_bool()) {
        SendError(client_id, id_value, "ephemeral must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      requested_ephemeral = eph_val->GetBool();
    }
    if (requested_isolation.has_value() && requested_ephemeral.has_value() &&
        ((*requested_isolation == "ephemeral") != *requested_ephemeral)) {
      SendError(client_id, id_value,
                "isolation and ephemeral parameters conflict",
                ipc::kErrInvalidArgument);
      return;
    }
    const bool has_explicit_isolation =
        requested_isolation.has_value() || requested_ephemeral.has_value();
    const bool requested_use_ephemeral =
        requested_isolation.has_value()
            ? (*requested_isolation == "ephemeral")
            : requested_ephemeral.value_or(false);
    if (!is_human && require_ephemeral_ && has_explicit_isolation &&
        !requested_use_ephemeral) {
      SendError(client_id, id_value,
                "Host policy requires ephemeral task isolation; shared "
                "isolation is blocked",
                ipc::kErrPolicyBlocked);
      return;
    }
    const bool use_ephemeral =
        has_explicit_isolation ? requested_use_ephemeral
                               : (!is_human && require_ephemeral_);

    const std::string* requested_window_mode = params.FindString("windowMode");
    if (requested_window_mode && *requested_window_mode != "window" &&
        *requested_window_mode != "tabGroup") {
      SendError(client_id, id_value,
                "windowMode must be \"window\" or \"tabGroup\"",
                ipc::kErrInvalidArgument);
      return;
    }

    const std::string* requested_profile = params.FindString("profileId");
    const std::string resolved_profile_id =
        (requested_profile && !requested_profile->empty()) ? *requested_profile
                                                           : "Default";
    content::BrowserContext* target_ctx = browser_context_.get();
    if (window_ops_.resolve_profile) {
      target_ctx = window_ops_.resolve_profile.Run(resolved_profile_id);
      if (!target_ctx) {
        SendError(client_id, id_value,
                  "Profile not found: " + resolved_profile_id,
                  ipc::kErrProfileNotFound);
        return;
      }
    } else if (requested_profile && *requested_profile != "Default") {
      SendError(client_id, id_value,
                "Profile not found: " + *requested_profile,
                ipc::kErrProfileNotFound);
      return;
    }

    for (const auto& [id, existing] : task_spaces_) {
      (void)id;
      if (existing.name == *name) {
        SendError(client_id, id_value,
                  "Task space name already in use: " + *name,
                  ipc::kErrTaskSpaceNameInUse);
        return;
      }
    }

    const std::string* requested_policy = params.FindString("policyMode");
    if (requested_policy && *requested_policy != "full" &&
        *requested_policy != "guarded") {
      SendError(client_id, id_value,
                "policyMode must be \"full\" or \"guarded\"",
                ipc::kErrInvalidArgument);
      return;
    }
    if (!is_human && default_policy_mode_ == "guarded" && requested_policy &&
        *requested_policy == "full") {
      SendError(client_id, id_value,
                "Default policy is guarded; agent cannot create full space",
                ipc::kErrPolicyBlocked);
      return;
    }

    content::BrowserContext* ephemeral_ctx = nullptr;
    if (use_ephemeral) {
      if (!window_ops_.create_ephemeral_profile) {
        SendError(client_id, id_value,
                  "Ephemeral profile isolation is not supported by this host",
                  ipc::kErrOperationFailed);
        return;
      }
      ephemeral_ctx = window_ops_.create_ephemeral_profile.Run(target_ctx);
      if (!ephemeral_ctx) {
        SendError(client_id, id_value, "Failed to create ephemeral profile",
                  ipc::kErrOperationFailed);
        return;
      }
      target_ctx = ephemeral_ctx;
    }

    TaskSpaceEntry space;
    space.id = next_space_id_++;
    space.task_id = *name;
    space.name = *name;
    space.created_by = "agent";
    space.owner_principal = client.principal_id;
    space.owner_label = client.label;
    space.is_ephemeral_profile = use_ephemeral;
    if (requested_window_mode) {
      space.window_mode = *requested_window_mode;
    }
    if (requested_policy) {
      space.policy_mode = *requested_policy;
      if (is_human && *requested_policy == "guarded") {
        space.policy_locked_by_human = true;
      }
    } else {
      space.policy_mode = default_policy_mode_;
      if (default_policy_set_by_human_ && space.policy_mode == "guarded") {
        space.policy_locked_by_human = true;
      }
    }
    space.profile_id = resolved_profile_id;
    space.profile_name = resolved_profile_id;
    if (window_ops_.list_profiles) {
      base::ListValue profs = window_ops_.list_profiles.Run();
      for (const base::Value& p : profs) {
        if (const base::DictValue* pd = p.GetIfDict()) {
          const std::string* pid = pd->FindString("id");
          const std::string* pname = pd->FindString("name");
          if (pid && *pid == resolved_profile_id && pname && !pname->empty()) {
            space.profile_name = *pname;
            break;
          }
        }
      }
    }
    space.profile_context = target_ctx;
    space.ownership = "agent";
    space.state = "agent";
    space.last_client_id = client_id;
    RenewLease(&space);
    if (!CreateShellTabLocked(&space, "about:blank")) {
      if (window_ops_.close_space) {
        window_ops_.close_space.Run(space.id);
      }
      if (ephemeral_ctx && window_ops_.destroy_ephemeral_profile) {
        space.profile_context = nullptr;
        window_ops_.destroy_ephemeral_profile.Run(ephemeral_ctx);
      }
      SendError(client_id, id_value,
                "Failed to create initial tab for task space",
                ipc::kErrWebContentsUnavailable);
      return;
    }
    RefreshRecentTabTitles(&space);

    base::DictValue res;
    res.Set("id", static_cast<int>(space.id));
    res.Set("taskId", space.task_id);
    res.Set("name", space.name);
    res.Set("policyMode", space.policy_mode);
    res.Set("isolation", space.is_ephemeral_profile ? "ephemeral" : "shared");
    res.Set("windowMode", space.window_mode);
    res.Set("principalId", space.owner_principal);
    client_selected_space_[client_id] = space.id;
    auto [inserted_it, inserted] =
        task_spaces_.emplace(space.id, std::move(space));
    (void)inserted;
    UpdateSpaceCapturers(&inserted_it->second, /*enabled=*/true);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodClaimTaskSpace) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    const std::optional<int> id_param = params.FindInt("id");
    const std::string* task_id = params.FindString("taskId");
    const std::string* new_name = params.FindString("name");
    if (!id_param.has_value() && (!task_id || task_id->empty())) {
      SendError(client_id, id_value, "id or taskId is required",
                ipc::kErrInvalidArgument);
      return;
    }
    TaskSpaceEntry* matched_space = nullptr;
    for (auto& [id, space] : task_spaces_) {
      const bool matched =
          (id_param.has_value() && id == static_cast<int64_t>(*id_param)) ||
          (task_id && !task_id->empty() &&
           (space.task_id == *task_id || space.name == *task_id));
      if (matched) {
        matched_space = &space;
        break;
      }
    }
    if (!matched_space) {
      SendError(client_id, id_value, "Task space not found",
                ipc::kErrTaskSpaceNotFound);
      return;
    }
    if (!is_human && !matched_space->owner_principal.empty() &&
        matched_space->owner_principal != client.principal_id) {
      SendError(client_id, id_value,
                "Task space belongs to another principal",
                ipc::kErrTaskSpaceUnavailable);
      return;
    }
    if (!is_human && matched_space->revoked_by_pause) {
      SendError(client_id, id_value,
                matched_space->user_control_reason.empty()
                    ? std::string("human_paused_revoked")
                    : matched_space->user_control_reason,
                ipc::kErrTaskSpaceUserInControl);
      return;
    }
    const std::string new_name_str = new_name ? *new_name : std::string();
    const bool needs_approval =
        !is_human && !matched_space->claim_approved &&
        ((matched_space->created_by == "user" &&
          matched_space->ownership == "user") ||
         IsHumanControlReason(matched_space->hand_off_reason));
    if (needs_approval) {
      if (!window_ops_.request_claim_approval) {
        if (IsHumanControlReason(matched_space->hand_off_reason)) {
          SendError(client_id, id_value,
                    matched_space->user_control_reason.empty()
                        ? std::string(ipc::kReasonManualTakeover)
                        : matched_space->user_control_reason,
                    ipc::kErrTaskSpaceUserInControl);
          return;
        }
      } else {
        if (matched_space->claim_approval_pending) {
          SendError(client_id, id_value,
                    "Claim approval is already pending for this task space",
                    ipc::kErrOperationFailed);
          return;
        }
        matched_space->claim_approval_pending = true;
        const std::string* label_param = params.FindString("clientLabel");
        if (!label_param || label_param->empty()) {
          label_param = params.FindString("clientName");
        }
        const std::string client_label =
            (label_param && !label_param->empty())
                ? *label_param
                : (!client.label.empty() ? client.label
                                         : std::string("Ego Agent"));
        std::optional<base::Value> id_copy;
        if (id_value) {
          id_copy = id_value->Clone();
        }
        window_ops_.request_claim_approval.Run(
            matched_space->id, client_label,
            base::BindOnce(&EgoShellHost::OnClaimApprovalResult,
                           weak_factory_.GetWeakPtr(), client_id,
                           std::move(id_copy), matched_space->id,
                           new_name_str));
        return;
      }
    }
    CompleteClaimTaskSpace(client_id, id_value, matched_space, new_name_str);
    return;
  }

  if (method == ipc::kMethodSelectTaskSpace) {
    const std::optional<int> id_param = params.FindInt("id");
    const std::optional<int> ts_param = params.FindInt("taskSpaceId");
    const std::optional<int> target_id =
        id_param.has_value() ? id_param : ts_param;
    if (!target_id.has_value() || *target_id <= 0) {
      client_selected_space_.erase(client_id);
      SendError(client_id, id_value, "id is required",
                ipc::kErrInvalidArgument);
      return;
    }
    const int64_t space_id = static_cast<int64_t>(*target_id);
    auto it = task_spaces_.find(space_id);
    if (it == task_spaces_.end()) {
      client_selected_space_.erase(client_id);
      SendError(client_id, id_value, "Task space not found",
                ipc::kErrTaskSpaceNotFound);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, &it->second, SpaceOp::kSelect)) {
      return;
    }
    client_selected_space_[client_id] = space_id;
    it->second.last_client_id = client_id;
    RenewLease(&it->second);
    if (GetClientIdentity(client_id).role == ClientRole::kAgent &&
        it->second.ownership == "agent" && !it->second.capturers_enabled) {
      UpdateSpaceCapturers(&it->second, /*enabled=*/true);
    }
    base::DictValue res;
    res.Set("id", static_cast<int>(space_id));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodCloseTaskSpace) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value,
                "No task space selected or task space not found",
                ipc::kErrTaskSpaceNotFound);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kClose)) {
      return;
    }
    const int64_t space_id = space->id;
    std::vector<base::WeakPtr<content::WebContents>> to_close;
    to_close.reserve(space->tabs.size());
    for (const auto& tab : space->tabs) {
      to_close.push_back(tab.web_contents);
    }

    if (window_ops_.close_space) {
      // Let RegisterBrowserDidClose -> OnSpaceBrowserClosed() remove the space
      // only when the window actually closes (safe across cancelled beforeunload).
      window_ops_.close_space.Run(space_id);
    } else {
      OnSpaceBrowserClosedOnUiThread(space_id);
      // Avoid triggering ShellPlatformDelegate::DidCloseLastWindow() ->
      // Shell::Shutdown() while the IPC pipe session is still open unless
      // this truly was the last Shell window; keeping the startup anchor Shell
      // alive leaves Shell::windows().size() >= 1 across TaskSpace lifecycles.
      for (const auto& wc : to_close) {
        if (!wc) {
          continue;
        }
        const size_t count =
            window_ops_.window_count ? window_ops_.window_count.Run() : 0u;
        if (count > 1u && window_ops_.close_window) {
          window_ops_.close_window.Run(wc.get());
        }
      }
    }

    const bool still_open = task_spaces_.contains(space_id);
    SendResult(client_id, id_value,
               base::Value(still_open
                               ? "Task space close requested (pending)."
                               : "1 task space closed."));
    return;
  }

  if (method == ipc::kMethodCompleteTaskSpace) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kComplete)) {
      return;
    }
    ++space->control_generation;
    space->ownership = "user";
    space->state = "completed";
    space->claim_approved = false;
    space->agent_active = false;
    space->user_control_reason.clear();
    space->hand_off_reason.clear();
    if (window_ops_.set_agent_task_state) {
      window_ops_.set_agent_task_state.Run(space->id, std::string());
    }
    DetachSentinelsForSpace(space);
    DetachClientCdpSessionsForSpace(space->id);
    UpdateSpaceCapturers(space, /*enabled=*/false);
    const std::string* summary = params.FindString("summary");
    base::DictValue res;
    res.Set("ok", true);
    res.Set("taskSpaceId", static_cast<int>(space->id));
    res.Set("summary", summary ? *summary : "");
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodHandOffTaskSpace) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kHandOff)) {
      return;
    }
    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    ++space->control_generation;
    space->ownership = "agentDelegatedToUser";
    space->state = "user_in_control";
    space->claim_approved = false;
    space->agent_active = false;
    const std::string* reason = params.FindString("reason");
    const std::string raw_reason =
        (reason && !reason->empty()) ? *reason : std::string();
    space->user_control_reason =
        !raw_reason.empty() ? raw_reason : std::string(ipc::kReasonManualTakeover);
    if (is_human) {
      space->hand_off_reason =
          (!raw_reason.empty() && IsHumanControlReason(raw_reason))
              ? raw_reason
              : ("human_" +
                 (!raw_reason.empty() ? raw_reason : std::string("handoff")));
    } else {
      space->hand_off_reason =
          !raw_reason.empty() ? raw_reason : std::string("agent_handoff");
    }
    if (window_ops_.set_agent_task_state) {
      window_ops_.set_agent_task_state.Run(space->id, std::string());
    }
    DetachSentinelsForSpace(space);
    DetachClientCdpSessionsForSpace(space->id);
    UpdateSpaceCapturers(space, /*enabled=*/false);
    base::DictValue res;
    res.Set("ok", true);
    res.Set("reason", space->user_control_reason);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodTakeOverTaskSpace) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!is_human && !space->owner_principal.empty() &&
        space->owner_principal != client.principal_id) {
      SendError(client_id, id_value,
                "Task space belongs to another principal",
                ipc::kErrTaskSpaceUnavailable);
      return;
    }
    if (!is_human && space->revoked_by_pause) {
      SendError(client_id, id_value,
                space->user_control_reason.empty()
                    ? std::string("human_paused_revoked")
                    : space->user_control_reason,
                ipc::kErrTaskSpaceUserInControl);
      return;
    }
    const bool needs_approval =
        !is_human && !space->claim_approved &&
        (space->ownership == "user" ||
         IsHumanControlReason(space->hand_off_reason));
    if (needs_approval) {
      if (!window_ops_.request_claim_approval) {
        if (space->created_by == "user" ||
            IsHumanControlReason(space->hand_off_reason)) {
          SendError(client_id, id_value,
                    space->user_control_reason.empty()
                        ? std::string(ipc::kReasonManualTakeover)
                        : space->user_control_reason,
                    ipc::kErrTaskSpaceUserInControl);
          return;
        }
      } else {
        if (space->claim_approval_pending) {
          SendError(client_id, id_value,
                    "Claim approval is already pending for this task space",
                    ipc::kErrOperationFailed);
          return;
        }
        space->claim_approval_pending = true;
        const std::string* label_param = params.FindString("clientLabel");
        if (!label_param || label_param->empty()) {
          label_param = params.FindString("clientName");
        }
        const std::string client_label =
            (label_param && !label_param->empty())
                ? *label_param
                : (!client.label.empty() ? client.label
                                         : std::string("Ego Agent"));
        std::optional<base::Value> id_copy;
        if (id_value) {
          id_copy = id_value->Clone();
        }
        window_ops_.request_claim_approval.Run(
            space->id, client_label,
            base::BindOnce(&EgoShellHost::OnClaimApprovalResult,
                           weak_factory_.GetWeakPtr(), client_id,
                           std::move(id_copy), space->id, std::string()));
        return;
      }
    }
    ++space->control_generation;
    space->ownership = "agent";
    space->state = "agent";
    space->user_control_reason.clear();
    space->hand_off_reason.clear();
    space->last_client_id = client_id;
    RenewLease(space);
    UpdateSpaceCapturers(space, /*enabled=*/true);
    client_selected_space_[client_id] = space->id;
    base::DictValue res;
    res.Set("ok", true);
    res.Set("taskSpaceId", static_cast<int>(space->id));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    FlushBufferedHandoffEvents(space, client_id);
    return;
  }

  if (method == ipc::kMethodRevokeSpace) {
    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    const bool revoke_all = params.FindBool("all").value_or(false);
    const std::string* reason_param = params.FindString("reason");
    const std::string reason = reason_param ? *reason_param : std::string();

    if (revoke_all) {
      if (!is_human) {
        SendError(client_id, id_value,
                  "Only human role may revoke all task spaces",
                  ipc::kErrPolicyBlocked);
        return;
      }
      base::ListValue revoked_ids;
      base::ListValue failed;
      for (auto& [id, space] : task_spaces_) {
        if (space.ownership == "agent") {
          RevokeSpaceInternal(&space, reason, /*by_human=*/true);
          revoked_ids.Append(static_cast<int>(id));
        }
      }
      base::DictValue res;
      res.Set("ok", true);
      res.Set("revokedIds", std::move(revoked_ids));
      res.Set("failed", std::move(failed));
      SendResult(client_id, id_value, base::Value(std::move(res)));
      return;
    }

    TaskSpaceEntry* space = nullptr;
    std::optional<int> explicit_id = params.FindInt("taskSpaceId");
    if (!explicit_id.has_value()) {
      explicit_id = params.FindInt("id");
    }
    if (explicit_id.has_value()) {
      auto it = task_spaces_.find(static_cast<int64_t>(*explicit_id));
      if (it != task_spaces_.end()) {
        space = &it->second;
      }
    } else {
      space = FindSpace(client_id, params);
    }
    if (!space) {
      SendError(client_id, id_value, "Task space not found",
                ipc::kErrTaskSpaceNotFound);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kRevoke)) {
      return;
    }
    RevokeSpaceInternal(space, reason, is_human);
    base::ListValue revoked_ids;
    revoked_ids.Append(static_cast<int>(space->id));
    base::DictValue res;
    res.Set("ok", true);
    res.Set("revokedIds", std::move(revoked_ids));
    res.Set("failed", base::ListValue());
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodSetAgentTaskState) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kOperate)) {
      return;
    }
    space->last_client_id = client_id;
    RenewLease(space);
    EnforceSensitiveDomainAutoGuard(space);
    const std::string* state_str = params.FindString("state");
    const bool active = params.FindBool("active").value_or(
        state_str && !state_str->empty());
    const std::string display_text =
        state_str ? *state_str : (active ? std::string("Working...") : std::string());
    space->agent_active = active;
    if (window_ops_.set_agent_task_state) {
      window_ops_.set_agent_task_state.Run(
          space->id, active ? display_text : std::string());
    }
    base::DictValue res;
    res.Set("ok", true);
    res.Set("active", space->agent_active);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodCreateTab) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kOperate)) {
      return;
    }
    space->last_client_id = client_id;
    RenewLease(space);
    const std::string* url = params.FindString("url");
    EnforceSensitiveDomainAutoGuard(space, url ? *url : std::string(), {});
    if (space->policy_mode == "guarded" && url &&
        (IsFileUrl(*url) ||
         (!space->allow_chrome_settings && IsGuardedRestrictedUrl(*url)))) {
      SendError(client_id, id_value,
                "EGO_POLICY_BLOCKED: Restricted URL in guarded mode: " + *url,
                ipc::kErrPolicyBlocked);
      return;
    }
    const TabEntry* tab =
        CreateShellTabLocked(space, url ? *url : "about:blank");
    if (!tab || !tab->web_contents) {
      SendError(client_id, id_value, "Failed to create tab WebContents",
                ipc::kErrWebContentsUnavailable);
      return;
    }
    SendResult(
        client_id, id_value,
        base::Value(BuildTabDescriptor(tab->web_contents.get(), tab->target_id,
                                       true,
                                       static_cast<int>(space->tabs.size() - 1))));
    return;
  }

  if (method == ipc::kMethodListTabs) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kOperate)) {
      return;
    }
    space->last_client_id = client_id;
    RenewLease(space);
    EnforceSensitiveDomainAutoGuard(space);
    base::DictValue res;
    res.Set("tabs", BuildTabList(space));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodSnapshot) {
    std::optional<base::Value> id_copy;
    if (id_value) {
      id_copy = id_value->Clone();
    }
    HandleSnapshot(client_id, std::move(id_copy), params);
    return;
  }

  if (method == ipc::kMethodAnimationHighlightMouseToPosition) {
    if (TaskSpaceEntry* space = FindSpace(client_id, params)) {
      if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kOperate)) {
        return;
      }
      space->last_client_id = client_id;
      RenewLease(space);
      EnforceSensitiveDomainAutoGuard(space);
      if (window_ops_.highlight_mouse) {
        const double x = params.FindDouble("x").value_or(0.0);
        const double y = params.FindDouble("y").value_or(0.0);
        window_ops_.highlight_mouse.Run(space->id, x, y);
      }
    }
    base::DictValue res;
    res.Set("ok", true);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodSetSpacePolicy) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kSetPolicy)) {
      return;
    }
    if (GetClientIdentity(client_id).role != ClientRole::kHuman) {
      EnforceSensitiveDomainAutoGuard(space);
    }
    const std::string* mode = params.FindString("policyMode");
    if (!mode) {
      mode = params.FindString("mode");
    }
    if (!mode || (*mode != "full" && *mode != "guarded")) {
      SendError(client_id, id_value,
                "policyMode must be \"full\" or \"guarded\"",
                ipc::kErrInvalidArgument);
      return;
    }
    const base::DictValue* allow = params.FindDict("allow");
    const auto resolve_opt = [&](const char* key) -> bool {
      if (allow) {
        if (std::optional<bool> v = allow->FindBool(key); v.has_value()) {
          return *v;
        }
      }
      return params.FindBool(key).value_or(false);
    };
    const bool req_eval = resolve_opt("allowRuntimeEvaluate");
    const bool req_cookies = resolve_opt("allowCookieReads");
    const bool req_chrome = resolve_opt("allowChromeSettings");
    const bool req_downloads = resolve_opt("allowExternalDownloads");

    const ClientIdentity& client = GetClientIdentity(client_id);
    const bool is_human = (client.role == ClientRole::kHuman);
    const bool locked =
        space->policy_locked_by_human || human_token_digest_.has_value();
    if (!is_human && space->policy_mode == "guarded" && locked) {
      const bool relaxing =
          (*mode == "full") ||
          (req_eval && !space->allow_runtime_evaluate) ||
          (req_cookies && !space->allow_cookie_reads) ||
          (req_chrome && !space->allow_chrome_settings) ||
          (req_downloads && !space->allow_external_downloads);
      if (relaxing) {
        SendError(client_id, id_value,
                  "Only human role may relax guarded policy",
                  ipc::kErrPolicyBlocked);
        return;
      }
    }

    space->policy_mode = *mode;
    if (is_human) {
      space->policy_locked_by_human = (*mode == "guarded");
    }
    space->allow_runtime_evaluate = req_eval;
    space->allow_cookie_reads = req_cookies;
    space->allow_chrome_settings = req_chrome;
    space->allow_external_downloads = req_downloads;
    if (space->ownership == "agent") {
      RenewLease(space);
    }

    base::DictValue res;
    res.Set("ok", true);
    res.Set("taskSpaceId", static_cast<int>(space->id));
    res.Set("policyMode", space->policy_mode);
    res.Set("allowRuntimeEvaluate", space->allow_runtime_evaluate);
    res.Set("allowCookieReads", space->allow_cookie_reads);
    res.Set("allowChromeSettings", space->allow_chrome_settings);
    res.Set("allowExternalDownloads", space->allow_external_downloads);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodEnableNetworkCapture) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kNetworkCapture)) {
      return;
    }
    space->last_client_id = client_id;
    RenewLease(space);
    SyncTabsFromEmbedder(space);
    PruneDeadTabs(space);
    EnforceSensitiveDomainAutoGuard(space);

    const bool enabled = params.FindBool("enabled").value_or(true);
    space->network_capture.enabled = enabled;
    if (const std::string* pat = params.FindString("urlPattern")) {
      space->network_capture.url_pattern = *pat;
    } else if (enabled && !params.Find("urlPattern")) {
      space->network_capture.url_pattern.clear();
    }
    if (std::optional<bool> inc_body = params.FindBool("includeBody");
        inc_body.has_value()) {
      space->network_capture.include_body = *inc_body;
    }
    if (const base::ListValue* codes = params.FindList("statusCodes")) {
      space->network_capture.status_codes.clear();
      for (const base::Value& v : *codes) {
        if (std::optional<int> c = v.GetIfInt(); c.has_value()) {
          space->network_capture.status_codes.push_back(*c);
        }
      }
    } else if (std::optional<int> status = params.FindInt("status");
               status.has_value()) {
      space->network_capture.status_codes = {*status};
    } else if (enabled) {
      space->network_capture.status_codes.clear();
    }
    space->network_capture.status_min = params.FindInt("statusMin");
    space->network_capture.status_max = params.FindInt("statusMax");
    if (std::optional<int> max_b = params.FindInt("maxBodyBytes");
        max_b.has_value() && *max_b > 0) {
      space->network_capture.max_body_bytes = std::min<size_t>(
          static_cast<size_t>(*max_b),
          TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes);
    }

    SyncSentinelNetworkForSpace(space);

    base::DictValue res;
    res.Set("ok", true);
    res.Set("taskSpaceId", static_cast<int>(space->id));
    res.Set("enabled", space->network_capture.enabled);
    res.Set("urlPattern", space->network_capture.url_pattern);
    res.Set("includeBody", space->network_capture.include_body);
    res.Set("entryCount",
            static_cast<int>(space->network_capture.entries.size()));
    res.Set("totalBytes",
            static_cast<int>(space->network_capture.total_payload_bytes));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodGetNetworkCaptures) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kNetworkCapture)) {
      return;
    }
    space->last_client_id = client_id;
    RenewLease(space);
    EnforceSensitiveDomainAutoGuard(space);

    const std::string* url_pat = params.FindString("urlPattern");
    const std::optional<int> status_eq = params.FindInt("status");
    const std::optional<int> status_min = params.FindInt("statusMin");
    const std::optional<int> status_max = params.FindInt("statusMax");
    const std::string* method_filter = params.FindString("method");
    const std::optional<bool> has_body = params.FindBool("hasBody");
    const std::string* body_contains = params.FindString("bodyContains");
    const bool clear_after = params.FindBool("clear").value_or(false);

    base::ListValue arr;
    for (const auto& entry : space->network_capture.entries) {
      if (url_pat && !url_pat->empty() &&
          !MatchesGlobPattern(entry.url, *url_pat)) {
        continue;
      }
      if (status_eq.has_value() && entry.status != *status_eq) {
        continue;
      }
      if (status_min.has_value() && entry.status < *status_min) {
        continue;
      }
      if (status_max.has_value() && entry.status > *status_max) {
        continue;
      }
      if (method_filter && !method_filter->empty() &&
          !base::EqualsCaseInsensitiveASCII(entry.method, *method_filter)) {
        continue;
      }
      if (has_body.has_value() && entry.body.empty() == *has_body) {
        continue;
      }
      if (body_contains && !body_contains->empty() &&
          entry.body.find(*body_contains) == std::string::npos) {
        continue;
      }
      base::DictValue item;
      item.Set("requestId", entry.request_id);
      item.Set("targetId", entry.target_id);
      item.Set("url", entry.url);
      item.Set("method", entry.method);
      item.Set("resourceType", entry.resource_type);
      item.Set("status", entry.status);
      item.Set("statusText", entry.status_text);
      item.Set("mimeType", entry.mime_type);
      base::DictValue headers_copy = entry.headers.Clone();
      if (space->policy_mode == "guarded") {
        StripSensitiveHeaders(&headers_copy);
      }
      item.Set("headers", std::move(headers_copy));
      item.Set("body", entry.body);
      item.Set("base64Encoded", entry.base64_encoded);
      item.Set("bodyTruncated", entry.body_truncated);
      item.Set("failed", entry.failed);
      item.Set("errorText", entry.error_text);
      item.Set("timestamp", entry.timestamp);
      arr.Append(std::move(item));
    }

    const int total_bytes =
        static_cast<int>(space->network_capture.total_payload_bytes);
    const int evicted_count =
        static_cast<int>(space->network_capture.evicted_count);
    const int entry_count = static_cast<int>(arr.size());
    if (clear_after) {
      space->network_capture.entries.clear();
      space->network_capture.inflight.clear();
      space->network_capture.inflight_order.clear();
      space->network_capture.total_payload_bytes = 0;
      space->network_capture.evicted_count = 0;
    }

    base::DictValue res;
    res.Set("taskSpaceId", static_cast<int>(space->id));
    res.Set("enabled", space->network_capture.enabled);
    res.Set("entryCount", entry_count);
    res.Set("totalBytes", total_bytes);
    res.Set("evictedCount", evicted_count);
    res.Set("entries", std::move(arr));
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  if (method == ipc::kMethodClearNetworkCaptures) {
    TaskSpaceEntry* space = FindSpace(client_id, params);
    if (!space) {
      SendError(client_id, id_value, "Task space not selected",
                ipc::kErrTaskSpaceNotSelected);
      return;
    }
    if (!AuthorizeSpace(client_id, id_value, space, SpaceOp::kNetworkCapture)) {
      return;
    }
    space->last_client_id = client_id;
    RenewLease(space);
    const int cleared = static_cast<int>(space->network_capture.entries.size());
    space->network_capture.entries.clear();
    space->network_capture.inflight.clear();
    space->network_capture.inflight_order.clear();
    space->network_capture.total_payload_bytes = 0;
    space->network_capture.evicted_count = 0;

    base::DictValue res;
    res.Set("ok", true);
    res.Set("taskSpaceId", static_cast<int>(space->id));
    res.Set("clearedCount", cleared);
    SendResult(client_id, id_value, base::Value(std::move(res)));
    return;
  }

  SendError(client_id, id_value, "Unknown method: " + method,
            ipc::kErrOperationFailed);
}

void EgoShellHost::HandleSnapshot(WinNamedPipeServer::ClientId client_id,
                                  std::optional<base::Value> id_copy,
                                  const base::DictValue& params) {
  TaskSpaceEntry* space = FindSpace(client_id, params);
  if (!space) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "Task space not selected", ipc::kErrTaskSpaceNotSelected);
    return;
  }
  if (!AuthorizeSpace(client_id, id_copy ? &*id_copy : nullptr, space,
                      SpaceOp::kSnapshot)) {
    return;
  }
  space->last_client_id = client_id;
  RenewLease(space);
  SyncTabsFromEmbedder(space);
  PruneDeadTabs(space);
  EnforceSensitiveDomainAutoGuard(space);
  if (space->tabs.empty()) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "WebContents unavailable for snapshot",
              ipc::kErrWebContentsUnavailable);
    return;
  }

  content::WebContents* wc = nullptr;
  const base::DictValue* opts = params.FindDict("options");
  if (opts) {
    if (const base::Value* target_id_val = opts->Find("targetId")) {
      const std::string* target_id = target_id_val->GetIfString();
      if (!target_id || target_id->empty()) {
        SendError(client_id, id_copy ? &*id_copy : nullptr,
                  "options.targetId must be a non-empty string",
                  ipc::kErrInvalidArgument);
        return;
      }
      for (const auto& tab : space->tabs) {
        if (tab.target_id == *target_id && tab.web_contents) {
          wc = tab.web_contents.get();
          break;
        }
      }
      if (!wc) {
        SendError(client_id, id_copy ? &*id_copy : nullptr,
                  "Target tab not found in task space: " + *target_id,
                  ipc::kErrWebContentsUnavailable);
        return;
      }
    }
  }
  if (!wc && window_ops_.get_active_web_contents) {
    wc = window_ops_.get_active_web_contents.Run(space->id);
  }
  if (!wc) {
    wc = space->tabs.back().web_contents.get();
  }
  if (!wc) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "WebContents unavailable for snapshot",
              ipc::kErrWebContentsUnavailable);
    return;
  }

  constexpr size_t kDefaultMaxChars = 512u * 1024u;
  constexpr size_t kMaxCharsCeiling = 2u * 1024u * 1024u;
  std::string scope = "full_page";
  size_t max_chars = kDefaultMaxChars;
  std::optional<int> root_backend_node_id;
  std::string root_frame_id;
  bool include_stable_locator = true;
  bool interactive_only = false;
  bool diff_mode = params.FindBool("diff").value_or(false);
  std::optional<bool> include_refs = params.FindBool("includeRefs");
  bool page_delta = false;
  bool reset_baseline = false;
  if (opts) {
    if (const std::string* s = opts->FindString("scope"); s && !s->empty()) {
      scope = *s;
    }
    root_backend_node_id = opts->FindInt("root");
    if (const std::string* fid = opts->FindString("frameId");
        fid && !fid->empty()) {
      root_frame_id = *fid;
    }
    include_stable_locator =
        opts->FindBool("includeStableLocator").value_or(true);
    interactive_only = opts->FindBool("interactiveOnly").value_or(false);
    if (std::optional<bool> d = opts->FindBool("diff"); d.has_value()) {
      diff_mode = *d;
    }
    if (std::optional<bool> ir = opts->FindBool("includeRefs");
        ir.has_value()) {
      include_refs = ir;
    }
    if (const base::Value* pd_val = opts->Find("pageDelta")) {
      if (!pd_val->is_bool()) {
        SendError(client_id, id_copy ? &*id_copy : nullptr,
                  "options.pageDelta must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      page_delta = pd_val->GetBool();
    }
    if (const base::Value* rb_val = opts->Find("resetBaseline")) {
      if (!rb_val->is_bool()) {
        SendError(client_id, id_copy ? &*id_copy : nullptr,
                  "options.resetBaseline must be a boolean",
                  ipc::kErrInvalidArgument);
        return;
      }
      reset_baseline = rb_val->GetBool();
    }
    if (std::optional<int> mc = opts->FindInt("maxChars"); mc.has_value()) {
      if (*mc == 0) {
        max_chars = kMaxCharsCeiling;
      } else if (*mc > 0) {
        max_chars =
            std::min<size_t>(static_cast<size_t>(*mc), kMaxCharsCeiling);
      }
    } else if (std::optional<int> ml = opts->FindInt("maxResultLength");
               ml.has_value()) {
      if (*ml == 0) {
        max_chars = kMaxCharsCeiling;
      } else if (*ml > 0) {
        max_chars =
            std::min<size_t>(static_cast<size_t>(*ml), kMaxCharsCeiling);
      }
    }
  }

  if (page_delta && !diff_mode) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "options.pageDelta requires options.diff=true",
              ipc::kErrInvalidArgument);
    return;
  }

  if (scope == "subtree" && !root_backend_node_id.has_value()) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "subtree scope requires root", ipc::kErrSnapshotFailed);
    return;
  }

  const gfx::Size container_size = wc->GetContainerBounds().size();
  const int viewport_width =
      container_size.width() > 0 ? container_size.width() : 1280;
  const int viewport_height =
      container_size.height() > 0 ? container_size.height() : 720;

  std::string main_frame_id;
  std::string main_document_token;
  std::vector<SnapshotFrameEntry> frames;
  std::vector<std::string> frame_fingerprint_parts;
  if (content::RenderFrameHost* main_rfh = wc->GetPrimaryMainFrame()) {
    main_frame_id = main_rfh->GetDevToolsFrameToken().ToString();
    if (main_rfh->IsActive()) {
      main_document_token = main_rfh->GetDocumentToken().ToString();
    }
    main_rfh->ForEachRenderFrameHost([&](content::RenderFrameHost* rfh) {
      if (!rfh || !rfh->IsRenderFrameLive() || !rfh->IsActive()) {
        return;
      }
      SnapshotFrameEntry entry;
      entry.frame_id = rfh->GetDevToolsFrameToken().ToString();
      if (content::RenderFrameHost* parent = rfh->GetParent()) {
        entry.parent_frame_id = parent->GetDevToolsFrameToken().ToString();
      }
      entry.url = rfh->GetLastCommittedURL().is_valid()
                      ? rfh->GetLastCommittedURL().spec()
                      : std::string();
      entry.ax_tree_id = rfh->GetAXTreeID().ToString();
      entry.document_token = rfh->GetDocumentToken().ToString();
      std::string part;
      part.reserve(entry.frame_id.size() + entry.document_token.size() +
                   entry.url.size() + 2u);
      part.append(entry.frame_id);
      part.push_back('\0');
      part.append(entry.document_token);
      part.push_back('\0');
      part.append(entry.url);
      frame_fingerprint_parts.push_back(std::move(part));
      frames.push_back(std::move(entry));
    });
  }
  std::string frames_fingerprint =
      ComputeFramesFingerprint(std::move(frame_fingerprint_parts));

  const GURL& last_url = wc->GetLastCommittedURL();
  std::string page_url = last_url.is_valid() ? last_url.spec() : std::string();
  std::string page_origin = last_url.is_valid()
                                ? last_url.DeprecatedGetOriginAsURL().spec()
                                : std::string();
  while (!page_origin.empty() && page_origin.back() == '/') {
    page_origin.pop_back();
  }

  std::string page_title = base::UTF16ToUTF8(wc->GetTitle());
  const int64_t space_id = space->id;
  const uint64_t captured_generation = space->control_generation;
  const std::string captured_owner_principal = space->owner_principal;
  const std::string principal_id = GetClientIdentity(client_id).principal_id;
  std::string snapshot_target_id = EgoCdpBridge::TargetIdForWebContents(wc);
  wc->RequestAXTreeSnapshot(
      base::BindOnce(&EgoShellHost::OnSnapshotTreeReceived,
                     weak_factory_.GetWeakPtr(), client_id, std::move(id_copy),
                     space_id, captured_generation, captured_owner_principal,
                     principal_id, std::move(page_title),
                     std::move(scope), std::move(main_frame_id),
                     std::move(main_document_token), std::move(page_origin),
                     std::move(page_url), std::move(frames_fingerprint),
                     root_backend_node_id, std::move(root_frame_id),
                     include_stable_locator, interactive_only,
                     std::move(frames), viewport_width, viewport_height,
                     max_chars, std::move(snapshot_target_id), diff_mode,
                     include_refs, page_delta, reset_baseline),
      ui::AXMode(ui::AXMode::kWebContents | ui::AXMode::kExtendedProperties),
      /*max_nodes=*/6000u, base::Seconds(5),
      content::WebContents::AXTreeSnapshotPolicy::kAll);
}

void EgoShellHost::OnSnapshotTreeReceived(
    WinNamedPipeServer::ClientId client_id,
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
    ui::AXTreeUpdate& update) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto sit = task_spaces_.find(space_id);
  if (sit == task_spaces_.end()) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "Task space closed during snapshot", ipc::kErrTaskSpaceNotFound);
    return;
  }
  if (sit->second.owner_principal != captured_owner_principal) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "Task space ownership changed during snapshot",
              ipc::kErrTaskSpaceUnavailable);
    return;
  }
  if (GetClientIdentity(client_id).role != ClientRole::kHuman &&
      (!policy_hydrated_ || agents_paused_)) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              !policy_hydrated_ ? std::string("host_policy_hydration_pending")
                                : (pause_reason_.empty()
                                       ? std::string("human_paused")
                                       : pause_reason_),
              !policy_hydrated_ ? ipc::kErrPolicyBlocked : ipc::kErrAgentPaused);
    return;
  }
  if (sit->second.ownership != "agent" ||
      sit->second.control_generation != captured_generation) {
    if (sit->second.revoked_by_pause) {
      SendError(client_id, id_copy ? &*id_copy : nullptr,
                sit->second.user_control_reason.empty()
                    ? std::string("human_paused_revoked")
                    : sit->second.user_control_reason,
                ipc::kErrTaskSpaceUserInControl);
    } else if (sit->second.ownership == "agentDelegatedToUser") {
      SendError(client_id, id_copy ? &*id_copy : nullptr,
                sit->second.user_control_reason.empty()
                    ? std::string(ipc::kReasonManualTakeover)
                    : sit->second.user_control_reason,
                ipc::kErrTaskSpaceUserInControl);
    } else {
      SendError(client_id, id_copy ? &*id_copy : nullptr,
                "Snapshot superseded by control transfer",
                sit->second.ownership == "agent" ? ipc::kErrSnapshotFailed
                                                 : ipc::kErrTaskSpaceInactive);
    }
    return;
  }

  std::string content;
  content.reserve(std::min<size_t>(max_chars, 16384u));
  base::ListValue refs;
  std::vector<std::pair<int, size_t>> ref_end_offsets;
  bool truncated = false;
  std::string tree_data_id;
  std::string tree_data_url;
  int root_dom_node_id = 0;
  int root_first_child_dom_id = 0;
  std::string tree_roots_fingerprint;

  if (update.has_tree_data) {
    if (update.tree_data.tree_id != ui::AXTreeIDUnknown()) {
      tree_data_id = update.tree_data.tree_id.ToString();
    }
    tree_data_url = update.tree_data.url;
  }

  SnapshotRefAssigner ref_assigner;

  if (update.nodes.empty()) {
    if (scope == "subtree") {
      SendError(client_id, id_copy ? &*id_copy : nullptr,
                "Stale ref: subtree root unavailable in empty document",
                ipc::kErrSnapshotFailed);
      return;
    }
    content.append("root");
    if (!page_title.empty()) {
      AppendEscapedName(&content, page_title);
    }
    content.push_back('\n');
  } else {
    bool tree_was_combined = false;
    int root_web_area_count = 0;
    for (const ui::AXNodeData& node : update.nodes) {
      if (node.HasIntAttribute(ax::mojom::IntAttribute::kDOMNodeIdDeprecated)) {
        tree_was_combined = true;
        break;
      }
      if (node.role == ax::mojom::Role::kRootWebArea &&
          ++root_web_area_count > 1) {
        tree_was_combined = true;
        break;
      }
    }

    std::unordered_map<ui::AXNodeID, const ui::AXNodeData*> node_map;
    node_map.reserve(update.nodes.size());
    for (const ui::AXNodeData& node : update.nodes) {
      node_map[node.id] = &node;
    }
    const ui::AXNodeData* root = &update.nodes[0];
    if (update.root_id != ui::kInvalidAXNodeID) {
      auto it = node_map.find(update.root_id);
      if (it != node_map.end()) {
        root = it->second;
      }
    }

    std::unordered_map<std::string, std::string> ax_tree_to_frame_id;
    ax_tree_to_frame_id.reserve(frames.size());
    std::unordered_map<std::string, std::string> frame_id_to_doc_token;
    frame_id_to_doc_token.reserve(frames.size());
    for (const auto& f : frames) {
      if (!f.ax_tree_id.empty() && !f.frame_id.empty()) {
        ax_tree_to_frame_id.emplace(f.ax_tree_id, f.frame_id);
      }
      if (!f.frame_id.empty() && !f.document_token.empty()) {
        frame_id_to_doc_token.emplace(f.frame_id, f.document_token);
      }
    }

    std::unordered_map<ui::AXNodeID, std::string> node_frames;
    node_frames.reserve(update.nodes.size());
    std::vector<const ui::AXNodeData*> dfs_nodes;
    dfs_nodes.reserve(update.nodes.size());
    std::unordered_map<std::string, int> href_counts;
    std::unordered_map<std::string, int> role_name_counts;
    PrepassSnapshotTree(node_map, root, tree_was_combined, main_frame_id,
                        ax_tree_to_frame_id, page_origin, &node_frames,
                        &dfs_nodes, &href_counts, &role_name_counts);

    root_dom_node_id = GetPreservedDomNodeId(*root, tree_was_combined);
    root_first_child_dom_id =
        GetFirstChildDomNodeId(*root, node_map, tree_was_combined);

    // Fingerprint every RootWebArea (including anonymous about:blank / srcdoc /
    // document.write() reloads whose RenderFrameHost DocumentToken or URL may
    // remain unchanged) so stale refs and diff baselines are never reused.
    std::vector<std::string> root_sig_parts;
    for (const ui::AXNodeData* candidate : dfs_nodes) {
      if (!candidate || candidate->role != ax::mojom::Role::kRootWebArea) {
        continue;
      }
      const int c_dom_id = GetPreservedDomNodeId(*candidate, tree_was_combined);
      const int c_first_dom_id =
          GetFirstChildDomNodeId(*candidate, node_map, tree_was_combined);
      const std::string_view c_url =
          candidate->HasStringAttribute(ax::mojom::StringAttribute::kUrl)
              ? std::string_view(candidate->GetStringAttribute(
                    ax::mojom::StringAttribute::kUrl))
              : std::string_view();
      auto c_fit = node_frames.find(candidate->id);
      const std::string& c_frame_id =
          c_fit != node_frames.end() ? c_fit->second : main_frame_id;
      std::string root_sig;
      root_sig.append(base::NumberToString(c_dom_id));
      root_sig.push_back(':');
      root_sig.append(base::NumberToString(c_first_dom_id));
      if (!c_url.empty()) {
        root_sig.push_back(':');
        root_sig.append(c_url);
      }
      // Attach each frame's root signature to its ref-key token so an
      // anonymous reload of one iframe invalidates only that iframe's refs.
      auto fdoc_it = frame_id_to_doc_token.find(c_frame_id);
      if (fdoc_it != frame_id_to_doc_token.end()) {
        fdoc_it->second.push_back('|');
        fdoc_it->second.append(root_sig);
      } else if (!c_frame_id.empty()) {
        frame_id_to_doc_token.emplace(c_frame_id, "|" + root_sig);
      }
      std::string part;
      part.reserve(c_frame_id.size() + root_sig.size() + 1u);
      part.append(c_frame_id);
      part.push_back('\0');
      part.append(root_sig);
      root_sig_parts.push_back(std::move(part));
    }
    tree_roots_fingerprint = ComputeFramesFingerprint(std::move(root_sig_parts));

    std::string ref_document_key;
    ref_document_key.reserve(main_document_token.size() + tree_data_id.size() +
                             tree_data_url.size() + 32u);
    ref_document_key.append(main_document_token);
    ref_document_key.push_back('\0');
    ref_document_key.append(tree_data_id);
    ref_document_key.push_back('\0');
    ref_document_key.append(tree_data_url);
    ref_document_key.push_back('\0');
    ref_document_key.append(base::NumberToString(root_dom_node_id));
    ref_document_key.push_back('\0');
    ref_document_key.append(base::NumberToString(root_first_child_dom_id));

    if (!snapshot_target_id.empty() && !main_document_token.empty()) {
      auto& ref_tables = sit->second.snapshot_ref_tables;
      auto tit = ref_tables.find(snapshot_target_id);
      if (tit == ref_tables.end()) {
        while (ref_tables.size() >=
               TaskSpaceEntry::SnapshotRefTable::kMaxTables) {
          auto victim = ref_tables.begin();
          for (auto scan = std::next(ref_tables.begin());
               scan != ref_tables.end(); ++scan) {
            if (scan->second.last_used_seq < victim->second.last_used_seq) {
              victim = scan;
            }
          }
          ref_tables.erase(victim);
        }
        tit = ref_tables
                  .emplace(snapshot_target_id,
                           TaskSpaceEntry::SnapshotRefTable{})
                  .first;
      }
      TaskSpaceEntry::SnapshotRefTable& ref_table = tit->second;
      if (ref_table.document_key != ref_document_key) {
        ref_table.document_key = std::move(ref_document_key);
        ref_table.next_ref_id = 1;
        ref_table.epoch = 1;
        ref_table.node_to_ref.clear();
      } else {
        ++ref_table.epoch;
      }
      ref_table.last_used_seq = ++sit->second.snapshot_ref_table_seq;
      ref_assigner.node_to_ref = &ref_table.node_to_ref;
      ref_assigner.next_ref_id = &ref_table.next_ref_id;
      ref_assigner.epoch = ref_table.epoch;
      ref_assigner.max_entries =
          TaskSpaceEntry::SnapshotRefTable::kMaxEntriesPerTable;
    }

    const ui::AXNodeData* start_node = root;
    if (scope == "subtree") {
      std::vector<const ui::AXNodeData*> matches;
      for (const ui::AXNodeData* candidate : dfs_nodes) {
        if (!candidate ||
            GetPreservedDomNodeId(*candidate, tree_was_combined) !=
                *root_backend_node_id) {
          continue;
        }
        if (!root_frame_id.empty()) {
          auto fit = node_frames.find(candidate->id);
          if (fit == node_frames.end() || fit->second != root_frame_id) {
            continue;
          }
        }
        matches.push_back(candidate);
      }
      if (matches.empty()) {
        SendError(client_id, id_copy ? &*id_copy : nullptr,
                  "Stale ref: subtree root not found in document",
                  ipc::kErrSnapshotFailed);
        return;
      }
      if (matches.size() > 1u) {
        const ui::AXNodeData* main_match = nullptr;
        int main_match_count = 0;
        if (root_frame_id.empty()) {
          for (const ui::AXNodeData* candidate : matches) {
            auto fit = node_frames.find(candidate->id);
            if (fit != node_frames.end() && fit->second == main_frame_id) {
              main_match = candidate;
              ++main_match_count;
            }
          }
        }
        if (main_match_count == 1 && main_match) {
          start_node = main_match;
        } else {
          SendError(client_id, id_copy ? &*id_copy : nullptr,
                    "Ambiguous subtree root matched multiple frames",
                    ipc::kErrSnapshotFailed);
          return;
        }
      } else {
        start_node = matches[0];
      }
    }

    std::unordered_map<ui::AXNodeID, gfx::Vector2dF> container_origins;
    container_origins.reserve(std::min<size_t>(update.nodes.size(), 256u));
    const bool only_within_viewport = (scope == "only_within_viewport");
    const gfx::RectF viewport_rect(
        0.0f, 0.0f, static_cast<float>(viewport_width),
        static_cast<float>(viewport_height));
    std::vector<SnapshotEmitOp> ops;
    ops.reserve(std::min<size_t>(update.nodes.size(), 512u));
    size_t min_emitted_bytes = 0;
    WalkSnapshotData(node_map, node_frames, frame_id_to_doc_token,
                     main_frame_id, page_origin, tree_was_combined,
                     include_stable_locator, interactive_only, href_counts,
                     role_name_counts, start_node, start_node, viewport_rect,
                     only_within_viewport, /*inside_protected=*/false,
                     gfx::Vector2dF(), &container_origins, /*walk_depth=*/0,
                     max_chars, &min_emitted_bytes, &ref_assigner, &ops, &refs,
                     &truncated);
    EmitSnapshotOps(ops, max_chars, &content, &ref_end_offsets, &truncated);
  }

  static constexpr std::string_view kTruncatedMarker = "\n[truncated]";
  if (truncated || content.size() > max_chars) {
    if (max_chars <= kTruncatedMarker.size()) {
      content.assign(kTruncatedMarker.substr(0, max_chars));
      refs.clear();
    } else {
      const size_t budget = max_chars - kTruncatedMarker.size();
      size_t cut = std::min(content.size(), budget);
      const size_t nl =
          cut > 0 ? content.rfind('\n', cut) : std::string::npos;
      if (nl != std::string::npos && nl > 0) {
        cut = nl;
      } else if (cut < content.size()) {
        while (cut > 0 &&
               (static_cast<unsigned char>(content[cut]) & 0xC0u) == 0x80u) {
          --cut;
        }
      }
      content.resize(cut);
      std::unordered_set<int> emitted_ref_ids;
      emitted_ref_ids.reserve(ref_end_offsets.size());
      for (const auto& [ref_id, end_offset] : ref_end_offsets) {
        if (end_offset <= cut) {
          emitted_ref_ids.insert(ref_id);
        }
      }
      refs = FilterRefsByIds(std::move(refs), emitted_ref_ids);
      content.append(kTruncatedMarker);
    }
  }

  const std::string target_key =
      snapshot_target_id.empty() ? std::string("active") : snapshot_target_id;
  std::string baseline_key;
  baseline_key.reserve(principal_id.size() + target_key.size() +
                       main_document_token.size() + page_url.size() +
                       frames_fingerprint.size() + tree_data_id.size() +
                       tree_data_url.size() + tree_roots_fingerprint.size() +
                       scope.size() + root_frame_id.size() + 112u);
  baseline_key.append(principal_id);
  baseline_key.push_back('\0');
  baseline_key.append(target_key);
  baseline_key.push_back('\0');
  baseline_key.append(main_document_token);
  baseline_key.push_back('\0');
  baseline_key.append(tree_data_id);
  baseline_key.push_back('\0');
  baseline_key.append(tree_data_url);
  baseline_key.push_back('\0');
  baseline_key.append(page_url);
  baseline_key.push_back('\0');
  baseline_key.append(frames_fingerprint);
  baseline_key.push_back('\0');
  baseline_key.append(tree_roots_fingerprint);
  baseline_key.push_back('\0');
  baseline_key.append(base::NumberToString(root_dom_node_id));
  baseline_key.push_back(':');
  baseline_key.append(base::NumberToString(root_first_child_dom_id));
  baseline_key.push_back('\0');
  baseline_key.append(scope);
  baseline_key.push_back('\0');
  if (root_backend_node_id.has_value()) {
    baseline_key.append(base::NumberToString(*root_backend_node_id));
  }
  baseline_key.push_back('\0');
  baseline_key.append(root_frame_id);
  baseline_key.push_back('\0');
  baseline_key.push_back(interactive_only ? '1' : '0');
  baseline_key.push_back('\0');
  baseline_key.push_back(include_stable_locator ? '1' : '0');
  baseline_key.push_back('\0');
  baseline_key.append(base::NumberToString(static_cast<unsigned long long>(max_chars)));
  baseline_key.push_back('\0');
  if (scope == "only_within_viewport") {
    baseline_key.append(base::NumberToString(viewport_width));
    baseline_key.push_back('x');
    baseline_key.append(base::NumberToString(viewport_height));
  }
  baseline_key.push_back('\0');
  baseline_key.append(page_delta ? "page_delta" : "diff");

  auto erase_baseline = [&](std::unordered_map<
                            std::string,
                            TaskSpaceEntry::SnapshotBaseline>::iterator it) {
    if (it->second.approx_bytes <= sit->second.snapshot_baseline_bytes) {
      sit->second.snapshot_baseline_bytes -= it->second.approx_bytes;
    } else {
      sit->second.snapshot_baseline_bytes = 0;
    }
    sit->second.snapshot_baselines.erase(it);
  };
  auto evict_baselines = [&]() {
    while (sit->second.snapshot_baselines.size() >
               TaskSpaceEntry::SnapshotBaseline::kMaxEntries ||
           sit->second.snapshot_baseline_bytes >
               TaskSpaceEntry::SnapshotBaseline::kMaxTotalBytes) {
      if (sit->second.snapshot_baselines.empty()) {
        sit->second.snapshot_baseline_bytes = 0;
        break;
      }
      auto victim = sit->second.snapshot_baselines.begin();
      for (auto scan = std::next(sit->second.snapshot_baselines.begin());
           scan != sit->second.snapshot_baselines.end(); ++scan) {
        if (scan->second.last_used_seq < victim->second.last_used_seq) {
          victim = scan;
        }
      }
      erase_baseline(victim);
    }
  };
  auto store_baseline = [&](std::string next_content,
                            std::vector<std::string> next_lines,
                            bool next_lines_ready) {
    const size_t approx_bytes =
        baseline_key.size() + next_content.size() +
        EstimateStringVectorBytes(next_lines);
    if (approx_bytes > TaskSpaceEntry::SnapshotBaseline::kMaxTotalBytes) {
      auto old_it = sit->second.snapshot_baselines.find(baseline_key);
      if (old_it != sit->second.snapshot_baselines.end()) {
        erase_baseline(old_it);
      }
      return;
    }
    auto old_it = sit->second.snapshot_baselines.find(baseline_key);
    if (old_it != sit->second.snapshot_baselines.end()) {
      if (old_it->second.approx_bytes <= sit->second.snapshot_baseline_bytes) {
        sit->second.snapshot_baseline_bytes -= old_it->second.approx_bytes;
      } else {
        sit->second.snapshot_baseline_bytes = 0;
      }
    }
    TaskSpaceEntry::SnapshotBaseline next_baseline;
    next_baseline.content = std::move(next_content);
    next_baseline.lines = std::move(next_lines);
    next_baseline.lines_ready = next_lines_ready;
    next_baseline.approx_bytes = approx_bytes;
    next_baseline.last_used_seq = ++sit->second.snapshot_baseline_seq;
    sit->second.snapshot_baseline_bytes += approx_bytes;
    if (old_it != sit->second.snapshot_baselines.end()) {
      old_it->second = std::move(next_baseline);
    } else {
      sit->second.snapshot_baselines.emplace(baseline_key,
                                             std::move(next_baseline));
    }
    evict_baselines();
  };

  base::DictValue res;
  if (diff_mode) {
    auto bit = sit->second.snapshot_baselines.find(baseline_key);
    if (reset_baseline && bit != sit->second.snapshot_baselines.end()) {
      erase_baseline(bit);
      bit = sit->second.snapshot_baselines.end();
    }
    bool unchanged = false;
    bool full = false;
    int added_count = 0;
    int removed_count = 0;
    base::ListValue changed_lines_val;
    std::string emitted_content;
    std::vector<std::string> new_lines;
    bool new_lines_ready = false;
    std::unordered_set<int> added_ref_ids;

    if (bit == sit->second.snapshot_baselines.end()) {
      full = true;
      added_count = static_cast<int>(CountSnapshotLines(content));
      emitted_content = content;
    } else if (bit->second.content == content) {
      unchanged = true;
      full = false;
      emitted_content = "[unchanged]";
      bit->second.last_used_seq = ++sit->second.snapshot_baseline_seq;
    } else {
      if (!bit->second.lines_ready) {
        const size_t old_bytes = bit->second.approx_bytes;
        bit->second.lines = SplitSnapshotLines(bit->second.content);
        bit->second.lines_ready = true;
        bit->second.approx_bytes =
            baseline_key.size() + bit->second.content.size() +
            EstimateStringVectorBytes(bit->second.lines);
        if (old_bytes <= sit->second.snapshot_baseline_bytes) {
          sit->second.snapshot_baseline_bytes -= old_bytes;
        } else {
          sit->second.snapshot_baseline_bytes = 0;
        }
        sit->second.snapshot_baseline_bytes += bit->second.approx_bytes;
      }
      new_lines = SplitSnapshotLines(content);
      new_lines_ready = true;
      std::vector<std::string> changed_lines;
      const bool diff_ok =
          ComputeLineDiff(bit->second.lines, new_lines, &changed_lines,
                          &added_count, &removed_count);
      if (!diff_ok || (added_count == 0 && removed_count == 0) ||
          changed_lines.size() > new_lines.size()) {
        full = true;
        added_count = static_cast<int>(new_lines.size());
        removed_count = static_cast<int>(bit->second.lines.size());
        emitted_content = content;
      } else {
        std::string diff_text = base::JoinString(changed_lines, "\n");
        std::string header = "[diff +" + base::NumberToString(added_count) +
                             " -" + base::NumberToString(removed_count) + "]";
        std::string compact =
            diff_text.empty() ? header : (header + "\n" + diff_text);
        if (compact.size() >= content.size()) {
          full = true;
          emitted_content = content;
        } else {
          full = false;
          if (!include_refs.value_or(false)) {
            added_ref_ids = ExtractAddedRefIds(changed_lines);
          }
          for (const std::string& line : changed_lines) {
            changed_lines_val.Append(line);
          }
          emitted_content = std::move(compact);
        }
      }
    }

    if (!unchanged) {
      store_baseline(std::move(content), std::move(new_lines), new_lines_ready);
    }

    res.Set("unchanged", unchanged);
    res.Set("changedLines", std::move(changed_lines_val));
    res.Set("addedCount", added_count);
    res.Set("removedCount", removed_count);
    res.Set("full", full);
    if (!full && !include_refs.value_or(false)) {
      if (unchanged) {
        refs = base::ListValue();
        res.Set("refsOmitted", true);
      } else {
        refs = FilterRefsByIds(std::move(refs), added_ref_ids);
        res.Set("refsFiltered", true);
      }
    }
    if (page_delta) {
      res.Set("pageDelta", true);
    }
    res.Set("content", std::move(emitted_content));
  } else {
    // Ordinary non-diff snapshot: NEVER split into lines and NEVER allocate a
    // baseline unless one already exists for this key.
    auto bit = sit->second.snapshot_baselines.find(baseline_key);
    if (bit != sit->second.snapshot_baselines.end()) {
      if (bit->second.content == content) {
        bit->second.last_used_seq = ++sit->second.snapshot_baseline_seq;
      } else {
        store_baseline(content, {}, /*next_lines_ready=*/false);
      }
    }
    res.Set("content", std::move(content));
  }
  res.Set("refs", std::move(refs));
  SendResult(client_id, id_copy ? &*id_copy : nullptr,
             base::Value(std::move(res)));
}

void EgoShellHost::CompleteClaimTaskSpace(
    WinNamedPipeServer::ClientId client_id,
    const base::Value* id_value,
    TaskSpaceEntry* space,
    const std::string& new_name) {
  if (!space) {
    return;
  }
  const ClientIdentity& client = GetClientIdentity(client_id);
  if (space->revoked_by_pause && client.role != ClientRole::kHuman) {
    SendError(client_id, id_value,
              space->user_control_reason.empty()
                  ? std::string("human_paused_revoked")
                  : space->user_control_reason,
              ipc::kErrTaskSpaceUserInControl);
    return;
  }
  space->claim_approved = true;
  space->claim_approval_pending = false;
  ++space->control_generation;
  space->ownership = "agent";
  space->state = "agent";
  space->user_control_reason.clear();
  space->hand_off_reason.clear();
  if (space->owner_principal.empty() || space->created_by == "user" ||
      client.role == ClientRole::kHuman) {
    space->owner_principal = client.principal_id;
    space->owner_label = client.label;
  }
  space->last_client_id = client_id;
  RenewLease(space);
  if (!new_name.empty()) {
    space->name = new_name;
  }
  UpdateSpaceCapturers(space, /*enabled=*/true);
  client_selected_space_[client_id] = space->id;

  base::DictValue res;
  res.Set("id", static_cast<int>(space->id));
  res.Set("taskId", space->task_id);
  res.Set("name", space->name);
  res.Set("policyMode", space->policy_mode);
  res.Set("tabs", BuildTabList(space));
  SendResult(client_id, id_value, base::Value(std::move(res)));
  FlushBufferedHandoffEvents(space, client_id);
}

void EgoShellHost::OnClaimApprovalResult(
    WinNamedPipeServer::ClientId client_id,
    std::optional<base::Value> id_copy,
    int64_t space_id,
    std::string new_name,
    bool approved) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto it = task_spaces_.find(space_id);
  if (it != task_spaces_.end()) {
    it->second.claim_approval_pending = false;
  }
  if (stopping_ || !connected_clients_.contains(client_id)) {
    return;
  }
  if (it == task_spaces_.end()) {
    SendError(client_id, id_copy ? &*id_copy : nullptr, "Task space not found",
              ipc::kErrTaskSpaceNotFound);
    return;
  }
  if (GetClientIdentity(client_id).role != ClientRole::kHuman) {
    if (!policy_hydrated_) {
      SendError(client_id, id_copy ? &*id_copy : nullptr,
                "host_policy_hydration_pending", ipc::kErrPolicyBlocked);
      return;
    }
    if (agents_paused_) {
      SendError(client_id, id_copy ? &*id_copy : nullptr,
                pause_reason_.empty() ? std::string("human_paused")
                                      : pause_reason_,
                ipc::kErrAgentPaused);
      return;
    }
    if (it->second.revoked_by_pause) {
      SendError(client_id, id_copy ? &*id_copy : nullptr,
                it->second.user_control_reason.empty()
                    ? std::string("human_paused_revoked")
                    : it->second.user_control_reason,
                ipc::kErrTaskSpaceUserInControl);
      return;
    }
  }
  if (!approved) {
    SendError(client_id, id_copy ? &*id_copy : nullptr,
              "User denied agent control of user-owned browser window",
              ipc::kErrTaskSpaceUserInControl);
    return;
  }
  CompleteClaimTaskSpace(client_id, id_copy ? &*id_copy : nullptr, &it->second,
                         new_name);
}

bool EgoShellHost::CheckGuardedPolicyForCdp(
    WinNamedPipeServer::ClientId client_id,
    const TaskSpaceEntry* space,
    const std::string& method,
    const base::DictValue& cdp_dict,
    const std::string& session_key) {
  (void)session_key;
  if (!space || space->policy_mode != "guarded") {
    return true;
  }
  std::string deny_reason;
  const base::DictValue* params = cdp_dict.FindDict("params");

  if (!space->allow_runtime_evaluate &&
      (method == "Runtime.evaluate" || method == "Runtime.callFunctionOn" ||
       method == "Runtime.compileScript" || method == "Runtime.runScript" ||
       method.starts_with("Page.addScriptToEvaluate"))) {
    deny_reason =
        "Runtime evaluation (" + method + ") is blocked in guarded mode";
  } else if (method.starts_with("Debugger.")) {
    deny_reason = "Debugger domain (" + method + ") is blocked in guarded mode";
  } else if (method == "Target.exposeDevToolsProtocol") {
    deny_reason =
        "Target.exposeDevToolsProtocol is blocked in guarded mode";
  } else if (method.starts_with("Fetch.")) {
    deny_reason = "Fetch domain (" + method + ") is blocked in guarded mode";
  } else if (method == "DOM.setFileInputFiles") {
    deny_reason = "DOM.setFileInputFiles is blocked in guarded mode";
  } else if (!space->allow_cookie_reads &&
             (method == "Network.getCookies" ||
              method == "Network.getAllCookies" ||
              method == "Storage.getCookies")) {
    deny_reason = "Raw cookie read (" + method + ") is blocked in guarded mode";
  } else if (method == "Network.setCookie" || method == "Network.setCookies" ||
             method == "Network.deleteCookies" ||
             method == "Network.clearBrowserCookies" ||
             method == "Storage.setCookies" ||
             method == "Storage.clearCookies" ||
             method == "Storage.clearDataForOrigin") {
    deny_reason =
        "Cookie/storage mutation (" + method + ") is blocked in guarded mode";
  } else if (method == "Page.navigate" || method == "Target.createTarget") {
    const std::string* url = params ? params->FindString("url") : nullptr;
    if (url && IsFileUrl(*url)) {
      deny_reason = "Navigation to file URL (" + *url +
                    ") is blocked in guarded mode";
    } else if (!space->allow_chrome_settings && url &&
               IsGuardedRestrictedUrl(*url)) {
      deny_reason = "Navigation to restricted URL (" + *url +
                    ") is blocked in guarded mode";
    }
  } else if (method == "Target.attachToTarget") {
    const std::string* tid = params ? params->FindString("targetId") : nullptr;
    if (tid && !tid->empty()) {
      if (content::WebContents* wc = FindWebContentsByTargetId(*tid)) {
        const GURL& committed = wc->GetLastCommittedURL();
        const GURL& visible = wc->GetVisibleURL();
        if (committed.SchemeIsFile() || visible.SchemeIsFile() ||
            IsFileUrl(committed.spec()) || IsFileUrl(visible.spec()) ||
            (!space->allow_chrome_settings &&
             (IsGuardedRestrictedUrl(committed.spec()) ||
              IsGuardedRestrictedUrl(visible.spec())))) {
          deny_reason =
              "Attaching to restricted URL target is blocked in guarded mode";
        }
      }
    }
  } else if (!space->allow_external_downloads &&
             (method == "Page.setDownloadBehavior" ||
              method == "Browser.setDownloadBehavior")) {
    const std::string* behavior =
        params ? params->FindString("behavior") : nullptr;
    if (!behavior || *behavior != "deny") {
      deny_reason =
          "External download writes (" + method + ") are blocked in guarded mode";
    }
  }

  if (deny_reason.empty()) {
    return true;
  }

  OnCdpSendErrorForClient(client_id, "EGO_POLICY_BLOCKED: " + deny_reason,
                          ipc::kErrPolicyBlocked);
  return false;
}

void EgoShellHost::FlushBufferedHandoffEvents(
    TaskSpaceEntry* space,
    WinNamedPipeServer::ClientId client_id) {
  if (!space) {
    return;
  }
  while (!space->buffered_handoff_events.empty()) {
    std::string evt = std::move(space->buffered_handoff_events.front());
    space->buffered_handoff_events.pop_front();
    SendTaggedCdpToClient(client_id, evt);
  }
  if (space->handoff_buffer_overflowed) {
    space->handoff_buffer_overflowed = false;
    base::DictValue params;
    params.Set("taskSpaceId", static_cast<int>(space->id));
    params.Set("droppedEvents", true);
    base::DictValue evt;
    evt.Set("method", "egoAutomated.handoffBufferOverflow");
    evt.Set("params", std::move(params));
    if (std::optional<std::string> json = base::WriteJson(evt)) {
      SendTaggedCdpToClient(client_id, *json);
    }
  }
}

void EgoShellHost::OnClientCdpMessage(WinNamedPipeServer::ClientId client_id,
                                        std::string_view json_payload) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!pipe_server_ || !pipe_server_->is_running() || json_payload.empty() ||
      !connected_clients_.contains(client_id)) {
    return;
  }

  const bool may_need_inspect =
      json_payload.find("\"targetInfos\"") != std::string_view::npos ||
      json_payload.find("\"sessionId\"") != std::string_view::npos ||
      json_payload.find("\"Target.") != std::string_view::npos ||
      json_payload.find("\"Page.frameNavigated\"") != std::string_view::npos ||
      json_payload.find("\"Page.javascriptDialog") != std::string_view::npos;

  if (!may_need_inspect) {
    SendTaggedCdpToClient(client_id, json_payload);
    return;
  }

  std::optional<base::DictValue> dict =
      base::JSONReader::ReadDict(json_payload, base::JSON_PARSE_RFC);
  if (!dict.has_value()) {
    SendTaggedCdpToClient(client_id, json_payload);
    return;
  }

  if (dict->Find("id")) {
    if (base::DictValue* result = dict->FindDict("result")) {
      if (base::ListValue* infos = result->FindList("targetInfos")) {
        const ClientIdentity& client = GetClientIdentity(client_id);
        const bool is_human = (client.role == ClientRole::kHuman);
        base::ListValue filtered;
        for (base::Value& item : *infos) {
          const base::DictValue* info = item.GetIfDict();
          const std::string* tid = info ? info->FindString("targetId") : nullptr;
          if (!tid || tid->empty()) {
            continue;
          }
          TaskSpaceEntry* space = nullptr;
          scoped_refptr<content::DevToolsAgentHost> host =
              content::DevToolsAgentHost::GetForId(*tid);
          if (host && host->GetWebContents()) {
            content::WebContents* wc = host->GetWebContents();
            content::WebContents* outer = wc->GetOutermostWebContents();
            space = FindSpaceByWebContents(outer ? outer : wc, false);
          } else {
            space = FindSpaceByTargetId(*tid);
          }
          if (space) {
            if (space->ownership == "agent" &&
                (is_human || space->owner_principal == client.principal_id)) {
              filtered.Append(std::move(item));
            }
            continue;
          }
          if (host && !host->GetWebContents()) {
            const std::string type = host->GetType();
            if (type != content::DevToolsAgentHost::kTypeBrowser &&
                type != content::DevToolsAgentHost::kTypeTab &&
                type != content::DevToolsAgentHost::kTypePage &&
                host->GetBrowserContext() != nullptr) {
              bool ctx_owned = false;
              for (const auto& [id, entry] : task_spaces_) {
                (void)id;
                if (entry.ownership == "agent" &&
                    (is_human || entry.owner_principal == client.principal_id)) {
                  content::BrowserContext* space_ctx =
                      entry.profile_context ? entry.profile_context.get()
                                            : browser_context_.get();
                  if (space_ctx == host->GetBrowserContext()) {
                    ctx_owned = true;
                    break;
                  }
                }
              }
              if (ctx_owned) {
                filtered.Append(std::move(item));
              }
            }
          }
        }
        *infos = std::move(filtered);
        if (std::optional<std::string> out = base::WriteJson(*dict)) {
          SendTaggedCdpToClient(client_id, *out);
        }
        return;
      }
      if (const std::string* attached_sid = result->FindString("sessionId");
          attached_sid && !attached_sid->empty()) {
        cdp_session_to_client_[*attached_sid] = client_id;
      }
    }
    SendTaggedCdpToClient(client_id, json_payload);
    return;
  }

  const std::string* sid = dict->FindString("sessionId");
  const std::string session_key = sid ? *sid : std::string();
  const std::string* method = dict->FindString("method");
  const ClientIdentity& client = GetClientIdentity(client_id);
  const bool is_human = (client.role == ClientRole::kHuman);
  auto is_space_authorized = [is_human, &client](const TaskSpaceEntry* sp) {
    return sp && (is_human || (!sp->owner_principal.empty() &&
                               sp->owner_principal == client.principal_id));
  };

  if (method && *method == "Target.attachedToTarget") {
    if (const base::DictValue* p = dict->FindDict("params")) {
      const std::string* child_sid = p->FindString("sessionId");
      const base::DictValue* info = p->FindDict("targetInfo");
      const std::string* tid = info ? info->FindString("targetId") : nullptr;
      const std::string* ttype = info ? info->FindString("type") : nullptr;
      TaskSpaceEntry* space = ResolveTargetEventSpace(p, session_key);
      if (!space) {
        return;
      }
      if (!is_space_authorized(space)) {
        if (child_sid && !child_sid->empty()) {
          if (auto bit = client_bridges_.find(client_id);
              bit != client_bridges_.end() && bit->second) {
            bit->second->DetachTargetSession(*child_sid);
          }
        }
        return;
      }
      if (child_sid && !child_sid->empty()) {
        cdp_session_to_space_[*child_sid] = space->id;
        cdp_session_to_client_[*child_sid] = client_id;
        if (tid && !tid->empty()) {
          cdp_session_to_target_[*child_sid] = *tid;
          target_to_space_[*tid] = space->id;
          if (ttype && *ttype == "page" && space->ownership == "agent") {
            EnsureSentinelAttachedForTarget(*tid);
          }
        }
      }
      if (space->ownership != "agent") {
        if (space->ownership == "agentDelegatedToUser" &&
            (space->last_client_id == 0 ||
             space->last_client_id == client_id)) {
          if (space->buffered_handoff_events.size() <
              TaskSpaceEntry::kMaxBufferedHandoffEvents) {
            space->buffered_handoff_events.emplace_back(json_payload);
          } else {
            space->handoff_buffer_overflowed = true;
          }
        }
        return;
      }
      SendTaggedCdpToClient(client_id, json_payload);
      return;
    }
  } else if (method && *method == "Target.detachedFromTarget") {
    if (const base::DictValue* p = dict->FindDict("params")) {
      if (const std::string* detached_sid = p->FindString("sessionId")) {
        TaskSpaceEntry* space = nullptr;
        if (auto sit = cdp_session_to_space_.find(*detached_sid);
            sit != cdp_session_to_space_.end()) {
          if (auto ts = task_spaces_.find(sit->second);
              ts != task_spaces_.end()) {
            space = &ts->second;
          }
        }
        if (auto cit = cdp_session_to_client_.find(*detached_sid);
            cit != cdp_session_to_client_.end() && cit->second == client_id) {
          cdp_session_to_space_.erase(*detached_sid);
          cdp_session_to_target_.erase(*detached_sid);
          cdp_session_to_client_.erase(cit);
        }
        if (space && (!is_space_authorized(space) || space->ownership != "agent")) {
          return;
        }
      }
    }
  } else if (session_key.empty() && method &&
             method->starts_with("Target.")) {
    const base::DictValue* p = dict->FindDict("params");
    const std::string* tid = p ? p->FindString("targetId") : nullptr;
    if (!tid && p) {
      if (const base::DictValue* info = p->FindDict("targetInfo")) {
        tid = info->FindString("targetId");
      }
    }
    TaskSpaceEntry* space = ResolveTargetEventSpace(p, session_key);
    if (!space) {
      return;
    }
    if (tid && !tid->empty()) {
      if (*method == "Target.targetDestroyed") {
        open_dialogs_by_target_.erase(*tid);
        if (auto sit = sentinel_target_to_session_.find(*tid);
            sit != sentinel_target_to_session_.end()) {
          sentinel_network_enabled_sessions_.erase(sit->second);
          sentinel_session_to_target_.erase(sit->second);
          sentinel_target_to_session_.erase(sit);
        }
        target_to_space_.erase(*tid);
      } else {
        target_to_space_[*tid] = space->id;
        if (*method == "Target.targetInfoChanged") {
          if (const base::DictValue* info = p ? p->FindDict("targetInfo") : nullptr) {
            const std::string* url = info->FindString("url");
            const std::string* title = info->FindString("title");
            EnforceSensitiveDomainAutoGuard(
                space, url ? *url : std::string(),
                title ? *title : std::string());
          }
        }
      }
    }
    if (!is_space_authorized(space)) {
      return;
    }
    if (space->ownership != "agent") {
      if (space->ownership == "agentDelegatedToUser" &&
          (space->last_client_id == 0 || space->last_client_id == client_id)) {
        if (space->buffered_handoff_events.size() <
            TaskSpaceEntry::kMaxBufferedHandoffEvents) {
          space->buffered_handoff_events.emplace_back(json_payload);
        } else {
          space->handoff_buffer_overflowed = true;
        }
      }
      return;
    }
    SendTaggedCdpToClient(client_id, json_payload);
    return;
  }

  if (method && *method == "Page.frameNavigated" && !session_key.empty()) {
    if (auto sit = cdp_session_to_space_.find(session_key);
        sit != cdp_session_to_space_.end()) {
      if (auto ts = task_spaces_.find(sit->second); ts != task_spaces_.end()) {
        if (const base::DictValue* p = dict->FindDict("params")) {
          if (const base::DictValue* frame = p->FindDict("frame")) {
            if (const std::string* url = frame->FindString("url")) {
              EnforceSensitiveDomainAutoGuard(&ts->second, *url, {});
            }
          }
        }
      }
    }
  }

  if (method && *method == "Page.javascriptDialogOpening" &&
      !session_key.empty()) {
    if (auto tit = cdp_session_to_target_.find(session_key);
        tit != cdp_session_to_target_.end()) {
      const std::string& target_id = tit->second;
      if (const base::DictValue* p = dict->FindDict("params")) {
        OpenDialogState dlg;
        dlg.opened_by_client_id = client_id;
        dlg.params = p->Clone();
        open_dialogs_by_target_[target_id] = std::move(dlg);
      }
      if (content::WebContents* wc = FindWebContentsByTargetId(target_id)) {
        EgoCdpBridge::NotifyDialogStateForWebContents(wc, true);
      }
    }
  } else if (method && *method == "Page.javascriptDialogClosed" &&
             !session_key.empty()) {
    if (auto tit = cdp_session_to_target_.find(session_key);
        tit != cdp_session_to_target_.end()) {
      const std::string& target_id = tit->second;
      open_dialogs_by_target_.erase(target_id);
      if (content::WebContents* wc = FindWebContentsByTargetId(target_id)) {
        EgoCdpBridge::NotifyDialogStateForWebContents(wc, false);
      }
    }
  }

  if (!session_key.empty()) {
    if (auto sit = cdp_session_to_space_.find(session_key);
        sit != cdp_session_to_space_.end()) {
      if (auto ts = task_spaces_.find(sit->second); ts != task_spaces_.end()) {
        TaskSpaceEntry& space = ts->second;
        if (!is_space_authorized(&space)) {
          return;
        }
        if (space.ownership != "agent") {
          if (space.ownership == "agentDelegatedToUser" &&
              (space.last_client_id == 0 ||
               space.last_client_id == client_id)) {
            if (space.buffered_handoff_events.size() <
                TaskSpaceEntry::kMaxBufferedHandoffEvents) {
              space.buffered_handoff_events.emplace_back(json_payload);
            } else {
              space.handoff_buffer_overflowed = true;
            }
          }
          return;
        }
      }
    }
  }

  SendTaggedCdpToClient(client_id, json_payload);
}

void EgoShellHost::OnClientCdpSendError(WinNamedPipeServer::ClientId client_id,
                                          const std::string& message,
                                          const std::string& error_code) {
  OnCdpSendErrorForClient(client_id, message, error_code);
}

void EgoShellHost::OnSentinelCdpMessage(std::string_view json_payload) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (stopping_ || json_payload.empty()) {
    return;
  }
  std::optional<base::DictValue> dict =
      base::JSONReader::ReadDict(json_payload, base::JSON_PARSE_RFC);
  if (!dict.has_value()) {
    return;
  }

  if (const base::Value* id_val = dict->Find("id")) {
    const std::optional<int> cmd_id = id_val->GetIfInt();
    if (!cmd_id.has_value()) {
      return;
    }
    if (auto ait = pending_sentinel_attaches_.find(*cmd_id);
        ait != pending_sentinel_attaches_.end()) {
      std::string target_id = std::move(ait->second);
      pending_sentinel_attaches_.erase(ait);
      if (const base::DictValue* res = dict->FindDict("result")) {
        if (const std::string* sid = res->FindString("sessionId");
            sid && !sid->empty()) {
          sentinel_target_to_session_[target_id] = *sid;
          sentinel_session_to_target_[*sid] = target_id;
          if (dialog_sentinel_bridge_) {
            const int enable_id = next_sentinel_cdp_id_++;
            base::DictValue enable_cmd;
            enable_cmd.Set("id", enable_id);
            enable_cmd.Set("method", "Page.enable");
            enable_cmd.Set("sessionId", *sid);
            if (std::optional<std::string> enable_json =
                    base::WriteJson(enable_cmd)) {
              dialog_sentinel_bridge_->SendRawCdpMessageView(*enable_json);
            }
            if (TaskSpaceEntry* space = FindSpaceByTargetId(target_id);
                space && space->ownership == "agent" &&
                space->network_capture.enabled) {
              const int net_id = next_sentinel_cdp_id_++;
              base::DictValue net_cmd;
              net_cmd.Set("id", net_id);
              net_cmd.Set("method", "Network.enable");
              net_cmd.Set("sessionId", *sid);
              net_cmd.Set("params", base::DictValue());
              if (std::optional<std::string> net_json =
                      base::WriteJson(net_cmd)) {
                sentinel_network_enabled_sessions_.insert(*sid);
                dialog_sentinel_bridge_->SendRawCdpMessageView(*net_json);
              }
            }
          }
        }
      }
      return;
    }

    if (pending_sentinel_network_bodies_.contains(*cmd_id)) {
      HandleSentinelNetworkBodyReply(*cmd_id, *dict);
      return;
    }

    if (auto hit = pending_sentinel_dialog_handles_.find(*cmd_id);
        hit != pending_sentinel_dialog_handles_.end()) {
      PendingSentinelDialogHandle handle = std::move(hit->second);
      pending_sentinel_dialog_handles_.erase(hit);
      if (connected_clients_.contains(handle.client_id)) {
        base::DictValue reply;
        if (!handle.original_id.is_none()) {
          reply.Set("id", std::move(handle.original_id));
        }
        if (!handle.client_session_id.empty()) {
          reply.Set("sessionId", handle.client_session_id);
        }
        if (const base::Value* res = dict->Find("result")) {
          reply.Set("result", res->Clone());
        } else if (const base::Value* err = dict->Find("error")) {
          reply.Set("error", err->Clone());
        } else {
          reply.Set("result", base::DictValue());
        }
        if (std::optional<std::string> reply_json = base::WriteJson(reply)) {
          SendTaggedCdpToClient(handle.client_id, *reply_json);
        }
      }
      return;
    }
    return;
  }

  const std::string* sid = dict->FindString("sessionId");
  const std::string session_key = sid ? *sid : std::string();
  const std::string* method = dict->FindString("method");
  if (!method) {
    return;
  }

  if (*method == "Target.detachedFromTarget") {
    if (const base::DictValue* p = dict->FindDict("params")) {
      if (const std::string* detached_sid = p->FindString("sessionId")) {
        if (auto tit = sentinel_session_to_target_.find(*detached_sid);
            tit != sentinel_session_to_target_.end()) {
          sentinel_network_enabled_sessions_.erase(*detached_sid);
          sentinel_target_to_session_.erase(tit->second);
          sentinel_session_to_target_.erase(tit);
        }
      }
    }
    return;
  }

  if (session_key.empty()) {
    return;
  }
  auto tit = sentinel_session_to_target_.find(session_key);
  if (tit == sentinel_session_to_target_.end()) {
    return;
  }
  const std::string target_id = tit->second;

  if (*method == "Page.frameNavigated") {
    if (TaskSpaceEntry* space = FindSpaceByTargetId(target_id)) {
      if (const base::DictValue* p = dict->FindDict("params")) {
        if (const base::DictValue* frame = p->FindDict("frame")) {
          if (const std::string* url = frame->FindString("url")) {
            EnforceSensitiveDomainAutoGuard(space, *url, {});
          }
        }
      }
    }
  } else if (*method == "Page.javascriptDialogOpening") {
    if (const base::DictValue* p = dict->FindDict("params")) {
      if (!open_dialogs_by_target_.contains(target_id)) {
        OpenDialogState dlg;
        dlg.opened_by_client_id = 0;
        dlg.params = p->Clone();
        open_dialogs_by_target_[target_id] = std::move(dlg);
      }
      if (content::WebContents* wc = FindWebContentsByTargetId(target_id)) {
        EgoCdpBridge::NotifyDialogStateForWebContents(wc, true);
      }
    }
  } else if (*method == "Page.javascriptDialogClosed") {
    WinNamedPipeServer::ClientId opener = 0;
    bool had_dialog = false;
    if (auto dit = open_dialogs_by_target_.find(target_id);
        dit != open_dialogs_by_target_.end()) {
      opener = dit->second.opened_by_client_id;
      had_dialog = true;
      open_dialogs_by_target_.erase(dit);
    }
    if (content::WebContents* wc = FindWebContentsByTargetId(target_id)) {
      EgoCdpBridge::NotifyDialogStateForWebContents(wc, false);
    }
    if (had_dialog) {
      if (const base::DictValue* p = dict->FindDict("params")) {
        std::vector<std::pair<WinNamedPipeServer::ClientId, std::string>>
            pending_sends;
        for (const auto& [client_sid, mapped_tid] : cdp_session_to_target_) {
          if (mapped_tid != target_id) {
            continue;
          }
          auto cit = cdp_session_to_client_.find(client_sid);
          if (cit == cdp_session_to_client_.end() ||
              !connected_clients_.contains(cit->second) ||
              cit->second == opener) {
            continue;
          }
          base::DictValue evt;
          evt.Set("method", "Page.javascriptDialogClosed");
          evt.Set("sessionId", client_sid);
          evt.Set("params", p->Clone());
          if (std::optional<std::string> evt_json = base::WriteJson(evt)) {
            pending_sends.emplace_back(cit->second, std::move(*evt_json));
          }
        }
        for (const auto& [cid, evt_json] : pending_sends) {
          SendTaggedCdpToClient(cid, evt_json);
        }
      }
    }
  } else if (method->starts_with("Network.")) {
    HandleSentinelNetworkEvent(session_key, *method, dict->FindDict("params"));
  }
}

void EgoShellHost::SyncSentinelNetworkForSpace(TaskSpaceEntry* space) {
  if (!space) {
    return;
  }
  for (const auto& tab : space->tabs) {
    if (tab.target_id.empty()) {
      continue;
    }
    if (space->network_capture.enabled) {
      EnsureSentinelAttachedForTarget(tab.target_id);
      if (auto sit = sentinel_target_to_session_.find(tab.target_id);
          sit != sentinel_target_to_session_.end() && dialog_sentinel_bridge_) {
        if (!sentinel_network_enabled_sessions_.contains(sit->second)) {
          const int net_id = next_sentinel_cdp_id_++;
          base::DictValue cmd;
          cmd.Set("id", net_id);
          cmd.Set("method", "Network.enable");
          cmd.Set("sessionId", sit->second);
          cmd.Set("params", base::DictValue());
          if (std::optional<std::string> json = base::WriteJson(cmd)) {
            sentinel_network_enabled_sessions_.insert(sit->second);
            dialog_sentinel_bridge_->SendRawCdpMessageView(*json);
          }
        }
      }
    } else {
      if (auto sit = sentinel_target_to_session_.find(tab.target_id);
          sit != sentinel_target_to_session_.end() && dialog_sentinel_bridge_) {
        if (sentinel_network_enabled_sessions_.erase(sit->second) > 0) {
          const int net_id = next_sentinel_cdp_id_++;
          base::DictValue cmd;
          cmd.Set("id", net_id);
          cmd.Set("method", "Network.disable");
          cmd.Set("sessionId", sit->second);
          if (std::optional<std::string> json = base::WriteJson(cmd)) {
            dialog_sentinel_bridge_->SendRawCdpMessageView(*json);
          }
        }
      }
    }
  }
}

void EgoShellHost::HandleSentinelNetworkEvent(const std::string& session_id,
                                              const std::string& method,
                                              const base::DictValue* params) {
  if (!params) {
    return;
  }
  auto tit = sentinel_session_to_target_.find(session_id);
  if (tit == sentinel_session_to_target_.end()) {
    return;
  }
  const std::string& target_id = tit->second;
  TaskSpaceEntry* space = FindSpaceByTargetId(target_id);
  if (!space || space->ownership != "agent" || !space->network_capture.enabled) {
    return;
  }
  const std::string* req_id = params->FindString("requestId");
  if (!req_id || req_id->empty()) {
    return;
  }

  auto& cap = space->network_capture;
  const std::string inflight_key = MakeInflightKey(target_id, *req_id);
  auto evict_oldest_inflight = [&cap]() {
    while (cap.inflight.size() >=
               TaskSpaceEntry::NetworkCaptureState::kMaxInflight &&
           !cap.inflight_order.empty()) {
      std::string oldest = std::move(cap.inflight_order.front());
      cap.inflight_order.pop_front();
      cap.inflight.erase(oldest);
    }
    if (cap.inflight.size() >=
            TaskSpaceEntry::NetworkCaptureState::kMaxInflight &&
        !cap.inflight.empty()) {
      cap.inflight.erase(cap.inflight.begin());
    }
  };

  if (method == "Network.requestWillBeSent") {
    if (!cap.inflight.contains(inflight_key)) {
      evict_oldest_inflight();
      cap.inflight_order.push_back(inflight_key);
    }
    auto& entry = cap.inflight[inflight_key];
    entry.request_id = *req_id;
    entry.target_id = target_id;
    if (const base::DictValue* req = params->FindDict("request")) {
      if (const std::string* url = req->FindString("url")) {
        entry.url = *url;
        EnforceSensitiveDomainAutoGuard(space, *url, {});
      }
      if (const std::string* m = req->FindString("method")) {
        entry.method = *m;
      }
    }
    if (const std::string* rtype = params->FindString("type")) {
      entry.resource_type = *rtype;
    }
    if (std::optional<double> ts = params->FindDouble("wallTime"); ts.has_value()) {
      entry.timestamp = *ts;
    } else if (std::optional<double> mts = params->FindDouble("timestamp");
               mts.has_value()) {
      entry.timestamp = *mts;
    }
    return;
  }

  if (method == "Network.responseReceived") {
    auto it = cap.inflight.find(inflight_key);
    if (it == cap.inflight.end()) {
      evict_oldest_inflight();
      cap.inflight_order.push_back(inflight_key);
      it = cap.inflight
               .emplace(inflight_key, TaskSpaceEntry::NetworkCaptureEntry{})
               .first;
      it->second.request_id = *req_id;
      it->second.target_id = target_id;
    }
    auto& entry = it->second;
    if (const std::string* rtype = params->FindString("type")) {
      entry.resource_type = *rtype;
    }
    if (const base::DictValue* resp = params->FindDict("response")) {
      if (const std::string* url = resp->FindString("url");
          url && !url->empty()) {
        entry.url = *url;
        EnforceSensitiveDomainAutoGuard(space, *url, {});
      }
      if (std::optional<int> status = resp->FindInt("status"); status.has_value()) {
        entry.status = *status;
      }
      if (const std::string* st = resp->FindString("statusText")) {
        entry.status_text = *st;
      }
      if (const std::string* mime = resp->FindString("mimeType")) {
        entry.mime_type = *mime;
      }
      if (const base::DictValue* headers = resp->FindDict("headers")) {
        entry.headers = headers->Clone();
        if (space->policy_mode == "guarded") {
          StripSensitiveHeaders(&entry.headers);
        }
      }
    }
    return;
  }

  if (method == "Network.loadingFinished" || method == "Network.loadingFailed") {
    auto it = cap.inflight.find(inflight_key);
    if (it == cap.inflight.end()) {
      return;
    }
    TaskSpaceEntry::NetworkCaptureEntry entry = std::move(it->second);
    cap.inflight.erase(it);
    if (space->policy_mode == "guarded") {
      StripSensitiveHeaders(&entry.headers);
    }

    if (method == "Network.loadingFailed") {
      entry.failed = true;
      if (const std::string* err_txt = params->FindString("errorText")) {
        entry.error_text = *err_txt;
      }
    }

    if (!cap.url_pattern.empty() &&
        !MatchesGlobPattern(entry.url, cap.url_pattern)) {
      return;
    }
    if (!cap.status_codes.empty() &&
        std::ranges::find(cap.status_codes, entry.status) ==
            cap.status_codes.end()) {
      return;
    }
    if (cap.status_min.has_value() && entry.status < *cap.status_min) {
      return;
    }
    if (cap.status_max.has_value() && entry.status > *cap.status_max) {
      return;
    }

    const bool fetch_body =
        method == "Network.loadingFinished" && cap.include_body &&
        dialog_sentinel_bridge_ != nullptr;
    const std::string captured_req_id = entry.request_id;
    const std::string captured_target_id = entry.target_id;
    RecordNetworkCaptureEntry(space, std::move(entry));

    if (fetch_body) {
      const int body_cmd_id = next_sentinel_cdp_id_++;
      base::DictValue body_params;
      body_params.Set("requestId", captured_req_id);
      base::DictValue body_cmd;
      body_cmd.Set("id", body_cmd_id);
      body_cmd.Set("method", "Network.getResponseBody");
      body_cmd.Set("sessionId", session_id);
      body_cmd.Set("params", std::move(body_params));
      if (std::optional<std::string> body_json = base::WriteJson(body_cmd)) {
        pending_sentinel_network_bodies_[body_cmd_id] = {
            space->id, space->control_generation, captured_target_id,
            captured_req_id};
        dialog_sentinel_bridge_->SendRawCdpMessageView(*body_json);
      }
    }
  }
}

void EgoShellHost::HandleSentinelNetworkBodyReply(int cmd_id,
                                                  const base::DictValue& dict) {
  auto bit = pending_sentinel_network_bodies_.find(cmd_id);
  if (bit == pending_sentinel_network_bodies_.end()) {
    return;
  }
  const int64_t space_id = bit->second.space_id;
  const uint64_t captured_gen = bit->second.control_generation;
  const std::string target_id = std::move(bit->second.target_id);
  const std::string req_id = std::move(bit->second.request_id);
  pending_sentinel_network_bodies_.erase(bit);

  auto sit = task_spaces_.find(space_id);
  if (sit == task_spaces_.end() ||
      sit->second.control_generation != captured_gen ||
      sit->second.ownership != "agent") {
    return;
  }
  const base::DictValue* res = dict.FindDict("result");
  if (!res) {
    return;
  }
  const std::string* body = res->FindString("body");
  if (!body) {
    return;
  }
  TaskSpaceEntry& space = sit->second;
  auto& cap = space.network_capture;

  for (auto rit = cap.entries.rbegin(); rit != cap.entries.rend(); ++rit) {
    if (rit->request_id != req_id ||
        (!target_id.empty() && rit->target_id != target_id)) {
      continue;
    }
    const size_t old_bytes = rit->payload_bytes;
    const size_t base_bytes =
        old_bytes >= rit->body.size() ? old_bytes - rit->body.size() : 0;
    const size_t body_cap =
        std::min(cap.max_body_bytes,
                 TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes >
                         base_bytes
                     ? TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes -
                           base_bytes
                     : 0u);
    if (body->size() > body_cap) {
      rit->body = body->substr(0, body_cap);
      rit->body_truncated = true;
    } else {
      rit->body = *body;
    }
    rit->base64_encoded = res->FindBool("base64Encoded").value_or(false);
    rit->payload_bytes = base_bytes + rit->body.size();

    if (cap.total_payload_bytes >= old_bytes) {
      cap.total_payload_bytes -= old_bytes;
    } else {
      cap.total_payload_bytes = 0;
    }
    cap.total_payload_bytes += rit->payload_bytes;

    while (cap.entries.size() > 1u &&
           cap.total_payload_bytes >
               TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes) {
      const size_t front_bytes = cap.entries.front().payload_bytes;
      cap.total_payload_bytes = cap.total_payload_bytes >= front_bytes
                                    ? cap.total_payload_bytes - front_bytes
                                    : 0;
      cap.entries.pop_front();
      ++cap.evicted_count;
    }
    break;
  }
}

// static
void EgoShellHost::RecordNetworkCaptureEntry(
    TaskSpaceEntry* space,
    TaskSpaceEntry::NetworkCaptureEntry entry) {
  if (!space) {
    return;
  }
  auto& cap = space->network_capture;
  const size_t meta_bytes =
      entry.request_id.size() + entry.target_id.size() + entry.url.size() +
      entry.method.size() + entry.resource_type.size() +
      entry.status_text.size() + entry.mime_type.size() +
      entry.error_text.size() + EstimateDictBytes(entry.headers);
  if (meta_bytes + entry.body.size() >
      TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes) {
    const size_t body_cap =
        TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes > meta_bytes
            ? TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes - meta_bytes
            : 0u;
    entry.body.resize(body_cap);
    entry.body_truncated = true;
  }
  entry.payload_bytes = meta_bytes + entry.body.size();

  while (!cap.entries.empty() &&
         (cap.entries.size() >= TaskSpaceEntry::NetworkCaptureState::kMaxEntries ||
          cap.total_payload_bytes + entry.payload_bytes >
              TaskSpaceEntry::NetworkCaptureState::kMaxPayloadBytes)) {
    const size_t front_bytes = cap.entries.front().payload_bytes;
    cap.total_payload_bytes = cap.total_payload_bytes >= front_bytes
                                  ? cap.total_payload_bytes - front_bytes
                                  : 0;
    cap.entries.pop_front();
    ++cap.evicted_count;
  }

  cap.total_payload_bytes += entry.payload_bytes;
  cap.entries.push_back(std::move(entry));
}

void EgoShellHost::OnSentinelCdpError(const std::string& message,
                                        const std::string& error_code) {
  (void)message;
  (void)error_code;
}

void EgoShellHost::OnCdpSendErrorForClient(
    std::optional<WinNamedPipeServer::ClientId> client_id,
    const std::string& message,
    const std::string& error_code) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!client_id.has_value() || !connected_clients_.contains(*client_id)) {
    return;
  }
  base::DictValue payload;
  payload.Set(ipc::kKeyError, message);
  payload.Set(ipc::kKeyErrorCode, error_code);

  base::DictValue envelope;
  envelope.Set(ipc::kKeyEvent, ipc::kEventCdpError);
  envelope.Set(ipc::kKeyPayload, std::move(payload));

  SendEnvelopeToClient(*client_id, std::move(envelope));
}

bool EgoShellHost::SendEnvelopeToClient(WinNamedPipeServer::ClientId client_id,
                                        base::DictValue envelope) {
  std::optional<std::string> json = base::WriteJson(envelope);
  if (!json.has_value() || !pipe_server_ || !pipe_server_->is_running()) {
    return false;
  }
  if (json->size() > ipc::kMaxFrameBytes) {
    LOG(WARNING) << "IPC response exceeded max frame size (" << json->size()
                 << " bytes) for client " << client_id;
    return false;
  }
  if (!pipe_server_->SendFrame(client_id, *json)) {
    LOG(WARNING) << "SendFrame failed for client " << client_id
                 << "; disconnecting wedged/closed client";
    pipe_server_->DisconnectClient(client_id);
    HandleDisconnectOnUiThread(client_id);
    return false;
  }
  return true;
}

void EgoShellHost::SendTaggedCdpToClient(WinNamedPipeServer::ClientId client_id,
                                         std::string_view payload) {
  if (!pipe_server_ || !pipe_server_->is_running() || payload.empty()) {
    return;
  }
  if (payload.size() + 1u > ipc::kMaxFrameBytes) {
    LOG(WARNING) << "CDP payload exceeded max frame size (" << payload.size()
                 << " bytes) for client " << client_id;
    return;
  }
  if (!pipe_server_->SendTaggedFrame(client_id, ipc::kFastTagCdp, payload)) {
    LOG(WARNING) << "SendTaggedFrame failed for client " << client_id
                 << "; disconnecting wedged/closed client";
    pipe_server_->DisconnectClient(client_id);
    HandleDisconnectOnUiThread(client_id);
  }
}

void EgoShellHost::SendResult(WinNamedPipeServer::ClientId client_id,
                              const base::Value* id_value,
                              base::Value result) {
  base::DictValue env;
  if (id_value) {
    env.Set(ipc::kKeyId, id_value->Clone());
  }
  env.Set(ipc::kKeyResult, std::move(result));
  std::optional<std::string> json = base::WriteJson(env);
  if (!json.has_value()) {
    SendError(client_id, id_value, "Failed to encode IPC result",
              ipc::kErrResultConversionFailed);
    return;
  }
  if (json->size() > ipc::kMaxFrameBytes) {
    SendError(client_id, id_value, "IPC result exceeds maximum frame size",
              ipc::kErrResultConversionFailed);
    return;
  }
  if (!pipe_server_ || !pipe_server_->is_running()) {
    return;
  }
  if (!pipe_server_->SendFrame(client_id, *json)) {
    LOG(WARNING) << "SendFrame failed for client " << client_id
                 << "; disconnecting wedged/closed client";
    pipe_server_->DisconnectClient(client_id);
    HandleDisconnectOnUiThread(client_id);
  }
}

void EgoShellHost::SendError(WinNamedPipeServer::ClientId client_id,
                             const base::Value* id_value,
                             const std::string& error,
                             const std::string& error_code) {
  base::DictValue env;
  if (id_value) {
    env.Set(ipc::kKeyId, id_value->Clone());
  } else {
    env.Set(ipc::kKeyId, base::Value());
  }
  env.Set(ipc::kKeyError, error);
  env.Set(ipc::kKeyErrorCode, error_code);
  SendEnvelopeToClient(client_id, std::move(env));
}

EgoShellHost::TaskSpaceEntry* EgoShellHost::FindSpace(
    WinNamedPipeServer::ClientId client_id,
    const base::DictValue& params) {
  std::optional<int> id = params.FindInt("taskSpaceId");
  if (id.has_value()) {
    auto it = task_spaces_.find(static_cast<int64_t>(*id));
    return it == task_spaces_.end() ? nullptr : &it->second;
  }
  auto cit = client_selected_space_.find(client_id);
  if (cit != client_selected_space_.end()) {
    auto it = task_spaces_.find(cit->second);
    return it == task_spaces_.end() ? nullptr : &it->second;
  }
  return nullptr;
}

EgoShellHost::TaskSpaceEntry* EgoShellHost::FindSpaceByTargetId(
    const std::string& target_id) {
  if (target_id.empty()) {
    return nullptr;
  }
  for (auto& [id, space] : task_spaces_) {
    (void)id;
    for (const auto& tab : space.tabs) {
      if (tab.target_id == target_id) {
        return &space;
      }
    }
  }
  if (auto it = target_to_space_.find(target_id); it != target_to_space_.end()) {
    if (auto ts = task_spaces_.find(it->second); ts != task_spaces_.end()) {
      return &ts->second;
    }
  }
  return nullptr;
}

EgoShellHost::TaskSpaceEntry* EgoShellHost::FindSpaceByWebContents(
    content::WebContents* web_contents,
    bool sync_if_missing) {
  if (!web_contents) {
    return nullptr;
  }
  for (auto& [id, space] : task_spaces_) {
    (void)id;
    for (const auto& tab : space.tabs) {
      if (tab.web_contents.get() == web_contents) {
        return &space;
      }
    }
  }
  if (sync_if_missing) {
    for (auto& [id, space] : task_spaces_) {
      (void)id;
      SyncTabsFromEmbedder(&space);
      for (const auto& tab : space.tabs) {
        if (tab.web_contents.get() == web_contents) {
          return &space;
        }
      }
    }
  }
  return nullptr;
}

content::WebContents* EgoShellHost::FindWebContentsByTargetId(
    const std::string& target_id) {
  if (target_id.empty()) {
    return nullptr;
  }
  for (auto& [id, space] : task_spaces_) {
    (void)id;
    for (const auto& tab : space.tabs) {
      if (tab.target_id == target_id && tab.web_contents) {
        return tab.web_contents.get();
      }
    }
  }
  if (scoped_refptr<content::DevToolsAgentHost> host =
          content::DevToolsAgentHost::GetForId(target_id)) {
    return host->GetWebContents();
  }
  return nullptr;
}

EgoShellHost::TaskSpaceEntry* EgoShellHost::ResolveTargetEventSpace(
    const base::DictValue* params,
    std::string_view session_key) {
  if (!params) {
    return nullptr;
  }
  const base::DictValue* info = params->FindDict("targetInfo");
  const std::string* tid = params->FindString("targetId");
  if ((!tid || tid->empty()) && info) {
    tid = info->FindString("targetId");
  }
  const std::string* opener_id =
      info ? info->FindString("openerId") : nullptr;

  if (tid && !tid->empty()) {
    if (TaskSpaceEntry* space = FindSpaceByTargetId(*tid)) {
      return space;
    }
  }
  if (!session_key.empty()) {
    if (auto sit = cdp_session_to_space_.find(std::string(session_key));
        sit != cdp_session_to_space_.end()) {
      if (auto ts = task_spaces_.find(sit->second); ts != task_spaces_.end()) {
        return &ts->second;
      }
    }
  }
  if (opener_id && !opener_id->empty()) {
    if (TaskSpaceEntry* space = FindSpaceByTargetId(*opener_id)) {
      return space;
    }
  }
  if (tid && !tid->empty()) {
    for (auto& [id, space] : task_spaces_) {
      (void)id;
      SyncTabsFromEmbedder(&space);
    }
    if (TaskSpaceEntry* space = FindSpaceByTargetId(*tid)) {
      return space;
    }
  }
  return nullptr;
}

const EgoShellHost::TabEntry* EgoShellHost::CreateShellTabLocked(
    TaskSpaceEntry* space,
    const std::string& url) {
  GURL target_url(url.empty() ? "about:blank" : url);
  if (!target_url.is_valid()) {
    target_url = GURL("about:blank");
  }
  content::BrowserContext* ctx =
      space->profile_context ? space->profile_context.get()
                             : browser_context_.get();
  content::WebContents* wc = nullptr;
  if (space->window_mode == "tabGroup" && window_ops_.create_space_tab_in_group) {
    wc = window_ops_.create_space_tab_in_group.Run(space->id, ctx, target_url,
                                                   space->name);
  } else if (window_ops_.create_space_tab) {
    wc = window_ops_.create_space_tab.Run(space->id, ctx, target_url,
                                          space->name);
  } else if (window_ops_.create_window) {
    wc = window_ops_.create_window.Run(ctx, target_url);
  }
  if (!wc) {
    return nullptr;
  }
  if (window_ops_.attach_web_contents) {
    window_ops_.attach_web_contents.Run(space->id, wc);
  }
  EgoCdpBridge::EnsureReceiptObserverForWebContents(wc);
  TabEntry entry;
  entry.web_contents = wc->GetWeakPtr();
  entry.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
  entry.target_id =
      entry.agent_host ? entry.agent_host->GetId() : std::string();
  std::string created_target_id = entry.target_id;
  if (!created_target_id.empty()) {
    target_to_space_[created_target_id] = space->id;
  }
  const bool attach_sentinel = (space->ownership == "agent");
  if (attach_sentinel) {
    // Keep compositor unthrottled without forcing a display wake lock.
    entry.capturer_handle = wc->IncrementCapturerCount(
        gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/false,
        /*is_activity=*/true);
  }
  space->tabs.push_back(std::move(entry));
  if (attach_sentinel && !created_target_id.empty()) {
    EnsureSentinelAttachedForTarget(created_target_id);
  }
  return &space->tabs.back();
}

void EgoShellHost::SyncTabsFromEmbedder(TaskSpaceEntry* space) {
  if (!window_ops_.list_space_web_contents) {
    return;
  }
  std::vector<content::WebContents*> live_wcs =
      window_ops_.list_space_web_contents.Run(space->id);
  std::vector<TabEntry> synced;
  std::vector<std::string> new_sentinel_targets;
  synced.reserve(live_wcs.size());
  for (content::WebContents* wc : live_wcs) {
    if (!wc) {
      continue;
    }
    bool found = false;
    for (auto& existing : space->tabs) {
      if (existing.web_contents.get() == wc) {
        if (!existing.agent_host) {
          existing.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
          existing.target_id = existing.agent_host
                                   ? existing.agent_host->GetId()
                                   : std::string();
        }
        if (!existing.target_id.empty()) {
          target_to_space_[existing.target_id] = space->id;
        }
        synced.push_back(std::move(existing));
        found = true;
        break;
      }
    }
    if (!found) {
      EgoCdpBridge::EnsureReceiptObserverForWebContents(wc);
      if (window_ops_.attach_web_contents) {
        window_ops_.attach_web_contents.Run(space->id, wc);
      }
      TabEntry entry;
      entry.web_contents = wc->GetWeakPtr();
      entry.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
      entry.target_id =
          entry.agent_host ? entry.agent_host->GetId() : std::string();
      if (!entry.target_id.empty()) {
        target_to_space_[entry.target_id] = space->id;
        if (space->ownership == "agent") {
          new_sentinel_targets.push_back(entry.target_id);
        }
      }
      if (space->ownership == "agent") {
        entry.capturer_handle = wc->IncrementCapturerCount(
            gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/false,
            /*is_activity=*/true);
      }
      synced.push_back(std::move(entry));
    }
  }
  space->tabs = std::move(synced);
  RefreshRecentTabTitles(space);
  EnforceSensitiveDomainAutoGuard(space);
  for (const std::string& tid : new_sentinel_targets) {
    EnsureSentinelAttachedForTarget(tid);
  }
}

void EgoShellHost::UpdateSpaceCapturers(TaskSpaceEntry* space, bool enabled) {
  space->capturers_enabled = enabled;
  PruneDeadTabs(space);
  for (auto& tab : space->tabs) {
    if (!enabled) {
      tab.capturer_handle.RunAndReset();
    } else {
      if (tab.web_contents && !tab.capturer_handle) {
        tab.capturer_handle = tab.web_contents->IncrementCapturerCount(
            gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/false,
            /*is_activity=*/true);
      }
      if (!tab.target_id.empty()) {
        EnsureSentinelAttachedForTarget(tab.target_id);
      }
    }
  }
  if (window_ops_.set_space_visibility) {
    // Loss of an idle runner connection is not a request for human attention.
    window_ops_.set_space_visibility.Run(space->id, enabled,
                                         space->ownership != "agent");
  }
}

void EgoShellHost::DetachSentinelsForSpace(TaskSpaceEntry* space) {
  if (!space) {
    return;
  }
  for (const auto& tab : space->tabs) {
    if (tab.target_id.empty()) {
      continue;
    }
    for (auto ait = pending_sentinel_attaches_.begin();
         ait != pending_sentinel_attaches_.end();) {
      if (ait->second == tab.target_id) {
        ait = pending_sentinel_attaches_.erase(ait);
      } else {
        ++ait;
      }
    }
    if (auto sit = sentinel_target_to_session_.find(tab.target_id);
        sit != sentinel_target_to_session_.end()) {
      const std::string sid = sit->second;
      sentinel_network_enabled_sessions_.erase(sid);
      sentinel_session_to_target_.erase(sid);
      sentinel_target_to_session_.erase(sit);
      if (dialog_sentinel_bridge_) {
        dialog_sentinel_bridge_->DetachTargetSession(sid);
      }
    }
  }
  for (auto bit = pending_sentinel_network_bodies_.begin();
       bit != pending_sentinel_network_bodies_.end();) {
    if (bit->second.space_id == space->id) {
      bit = pending_sentinel_network_bodies_.erase(bit);
    } else {
      ++bit;
    }
  }
}

void EgoShellHost::DetachClientCdpSessionsForSpace(int64_t space_id) {
  std::vector<std::pair<std::string, WinNamedPipeServer::ClientId>> to_detach;
  for (const auto& [sid, sid_space] : cdp_session_to_space_) {
    if (sid_space != space_id) {
      continue;
    }
    WinNamedPipeServer::ClientId cid = 0;
    if (auto cit = cdp_session_to_client_.find(sid);
        cit != cdp_session_to_client_.end()) {
      cid = cit->second;
    }
    to_detach.emplace_back(sid, cid);
  }
  for (const auto& [sid, cid] : to_detach) {
    cdp_session_to_space_.erase(sid);
    cdp_session_to_client_.erase(sid);
    cdp_session_to_target_.erase(sid);
    if (cid != 0) {
      if (auto bit = client_bridges_.find(cid);
          bit != client_bridges_.end() && bit->second) {
        bit->second->DetachTargetSession(sid);
      }
    }
  }
  for (auto dit = pending_sentinel_dialog_handles_.begin();
       dit != pending_sentinel_dialog_handles_.end();) {
    auto tit = target_to_space_.find(dit->second.target_id);
    if (tit != target_to_space_.end() && tit->second == space_id) {
      dit = pending_sentinel_dialog_handles_.erase(dit);
    } else {
      ++dit;
    }
  }
}

void EgoShellHost::RevokeSpaceInternal(TaskSpaceEntry* space,
                                       const std::string& reason,
                                       bool by_human,
                                       bool revoked_by_pause) {
  if (!space) {
    return;
  }
  ++space->control_generation;
  space->ownership = "agentDelegatedToUser";
  space->state = "user_in_control";
  space->claim_approved = false;
  space->agent_active = false;
  if (revoked_by_pause) {
    space->revoked_by_pause = true;
  }
  const std::string effective =
      !reason.empty()
          ? reason
          : (revoked_by_pause
                 ? std::string("human_paused_revoked")
                 : (by_human ? std::string("human_revoked")
                             : std::string("agent_revoked")));
  space->user_control_reason = effective;
  if (revoked_by_pause) {
    space->hand_off_reason = "human_paused_revoked";
  } else if (by_human) {
    space->hand_off_reason = IsHumanControlReason(effective)
                                 ? effective
                                 : ("human_" + effective);
  } else {
    space->hand_off_reason = effective;
  }
  if (window_ops_.set_agent_task_state) {
    window_ops_.set_agent_task_state.Run(space->id, std::string());
  }
  space->snapshot_baselines.clear();
  space->snapshot_baseline_bytes = 0;
  space->snapshot_ref_tables.clear();
  DetachSentinelsForSpace(space);
  DetachClientCdpSessionsForSpace(space->id);
  UpdateSpaceCapturers(space, /*enabled=*/false);
}

bool EgoShellHost::IsAgentGateBlocked(WinNamedPipeServer::ClientId client_id,
                                      const base::Value* id_value,
                                      bool is_cdp) {
  const ClientIdentity& client = GetClientIdentity(client_id);
  if (client.role == ClientRole::kHuman) {
    return false;
  }
  if (!policy_hydrated_) {
    if (is_cdp) {
      OnCdpSendErrorForClient(client_id, "host_policy_hydration_pending",
                              ipc::kErrPolicyBlocked);
    } else {
      SendError(client_id, id_value, "host_policy_hydration_pending",
                ipc::kErrPolicyBlocked);
    }
    return true;
  }
  if (agents_paused_) {
    const std::string msg =
        pause_reason_.empty() ? std::string("human_paused") : pause_reason_;
    if (is_cdp) {
      OnCdpSendErrorForClient(client_id, msg, ipc::kErrAgentPaused);
    } else {
      SendError(client_id, id_value, msg, ipc::kErrAgentPaused);
    }
    return true;
  }
  return false;
}

base::DictValue EgoShellHost::BuildHostPolicyStateDict(
    bool include_sensitive_domains) const {
  int active_agent_count = 0;
  int shared_agent_count = 0;
  int revoked_by_pause_count = 0;
  for (const auto& [id, space] : task_spaces_) {
    (void)id;
    if (space.ownership == "agent") {
      ++active_agent_count;
      if (!space.is_ephemeral_profile) {
        ++shared_agent_count;
      }
    }
    if (space.revoked_by_pause) {
      ++revoked_by_pause_count;
    }
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("paused", agents_paused_);
  res.Set("pauseReason", pause_reason_);
  res.Set("pauseGeneration", static_cast<double>(pause_generation_));
  res.Set("hydrated", policy_hydrated_);
  res.Set("hydrationRequired", hydration_required_);
  res.Set("defaultPolicy", default_policy_mode_);
  res.Set("defaultPolicyLockedByHuman", default_policy_set_by_human_);
  res.Set("autoGuardEnabled", auto_guard_enabled_);
  res.Set("requireEphemeral", require_ephemeral_);
  res.Set("ephemeralSupported",
          static_cast<bool>(window_ops_.create_ephemeral_profile));
  res.Set("sensitiveDomainsCount", static_cast<int>(sensitive_domains_.size()));
  res.Set("activeAgentSpaceCount", active_agent_count);
  res.Set("sharedAgentSpaceCount", shared_agent_count);
  res.Set("revokedByPauseCount", revoked_by_pause_count);
  if (include_sensitive_domains) {
    base::ListValue domains_out;
    for (const std::string& d : sensitive_domains_) {
      domains_out.Append(d);
    }
    res.Set("sensitiveDomains", std::move(domains_out));
  }
  return res;
}

std::string EgoShellHost::FindSensitiveDomainMatch(
    std::string_view text_or_url) const {
  std::string matched;
  if (IsSensitiveDomainMatch(text_or_url, sensitive_domains_, &matched)) {
    return matched;
  }
  return std::string();
}

bool EgoShellHost::EnforceSensitiveDomainAutoGuard(
    TaskSpaceEntry* space,
    std::string_view candidate_url,
    std::string_view candidate_title) {
  if (!space || space->ownership != "agent" || !auto_guard_enabled_ ||
      sensitive_domains_.empty()) {
    return false;
  }
  std::string matched = FindSensitiveDomainMatch(candidate_url);
  if (matched.empty()) {
    matched = FindSensitiveDomainMatch(candidate_title);
  }
  if (matched.empty()) {
    for (const auto& tab : space->tabs) {
      if (!tab.web_contents) {
        continue;
      }
      const GURL& committed = tab.web_contents->GetLastCommittedURL();
      if (committed.is_valid() && !committed.is_empty()) {
        matched = FindSensitiveDomainMatch(committed.spec());
        if (!matched.empty()) {
          break;
        }
      }
      const GURL& visible = tab.web_contents->GetVisibleURL();
      if (visible.is_valid() && !visible.is_empty()) {
        matched = FindSensitiveDomainMatch(visible.spec());
        if (!matched.empty()) {
          break;
        }
      }
      const std::string title = base::UTF16ToUTF8(tab.web_contents->GetTitle());
      matched = FindSensitiveDomainMatch(title);
      if (!matched.empty()) {
        break;
      }
    }
  }
  if (matched.empty()) {
    return false;
  }
  if (space->sensitive_match.empty()) {
    space->sensitive_match = matched;
  }
  if (space->policy_mode == "guarded" && space->policy_locked_by_human) {
    return false;
  }
  space->policy_mode = "guarded";
  space->policy_locked_by_human = true;
  space->auto_guarded = true;
  space->sensitive_match = matched;
  for (auto& entry : space->network_capture.entries) {
    StripSensitiveHeaders(&entry.headers);
  }
  for (auto& [key, entry] : space->network_capture.inflight) {
    (void)key;
    StripSensitiveHeaders(&entry.headers);
  }
  return true;
}

std::vector<int64_t> EgoShellHost::SweepAutoGuardAcrossAgentSpaces() {
  std::vector<int64_t> guarded_ids;
  if (!auto_guard_enabled_ || sensitive_domains_.empty()) {
    return guarded_ids;
  }
  for (auto& [id, space] : task_spaces_) {
    if (space.ownership != "agent") {
      continue;
    }
    const bool was_guarded_and_locked =
        (space.policy_mode == "guarded" && space.policy_locked_by_human);
    SyncTabsFromEmbedder(&space);
    PruneDeadTabs(&space);
    const bool guarded_now = EnforceSensitiveDomainAutoGuard(&space);
    if (!was_guarded_and_locked &&
        (guarded_now || (space.auto_guarded && space.policy_mode == "guarded" &&
                         space.policy_locked_by_human))) {
      guarded_ids.push_back(id);
    }
  }
  return guarded_ids;
}

std::vector<int64_t> EgoShellHost::PauseAllAgentSpaces(
    const std::string& reason) {
  const std::string effective =
      reason.empty() ? std::string("human_paused") : reason;
  agents_paused_ = true;
  pause_reason_ = effective;
  ++pause_generation_;
  std::vector<int64_t> revoked_ids;
  for (auto& [id, space] : task_spaces_) {
    if (space.ownership == "agent") {
      RevokeSpaceInternal(&space, effective, /*by_human=*/true,
                          /*revoked_by_pause=*/true);
      revoked_ids.push_back(id);
    }
  }
  return revoked_ids;
}

void EgoShellHost::NotifyPauseObservers() {
  // The runner needs to cancel in-flight scripts and queued work even if a
  // human resumes before its next request. Only authenticated opt-in control
  // clients receive these events. Never forward user-supplied pause reasons.
  std::vector<WinNamedPipeServer::ClientId> observers;
  for (const auto& [id, identity] : client_identities_) {
    if (identity.role == ClientRole::kHuman && identity.watch_pause) {
      observers.push_back(id);
    }
  }
  // Sending to a disconnected observer can remove it from client_identities_.
  for (const auto id : observers) {
    base::DictValue payload;
    payload.Set("paused", agents_paused_);
    payload.Set("pauseGeneration", static_cast<double>(pause_generation_));
    base::DictValue envelope;
    envelope.Set(ipc::kKeyEvent, ipc::kEventPauseStateChanged);
    envelope.Set(ipc::kKeyPayload, std::move(payload));
    SendEnvelopeToClient(id, std::move(envelope));
  }
}

const EgoShellHost::ClientIdentity& EgoShellHost::GetClientIdentity(
    WinNamedPipeServer::ClientId client_id) const {
  static const ClientIdentity kDefaultIdentity{};
  auto it = client_identities_.find(client_id);
  return it != client_identities_.end() ? it->second : kDefaultIdentity;
}

void EgoShellHost::RenewLease(TaskSpaceEntry* space) {
  if (space) {
    space->lease_deadline = base::TimeTicks::Now() + base::Minutes(10);
  }
}

bool EgoShellHost::AuthorizeSpace(WinNamedPipeServer::ClientId client_id,
                                  const base::Value* id_value,
                                  const TaskSpaceEntry* space,
                                  SpaceOp op,
                                  bool is_cdp) {
  if (!space) {
    return true;
  }
  const ClientIdentity& client = GetClientIdentity(client_id);
  const bool is_human = (client.role == ClientRole::kHuman);
  const bool is_owner = !space->owner_principal.empty() &&
                        space->owner_principal == client.principal_id;

  auto fail = [&](const std::string& msg, const std::string& code) {
    if (is_cdp) {
      OnCdpSendErrorForClient(client_id, msg, code);
    } else {
      SendError(client_id, id_value, msg, code);
    }
    return false;
  };

  if (op == SpaceOp::kRevoke) {
    if (!is_human && !is_owner) {
      return fail("Only human role or owning principal may revoke task space",
                  ipc::kErrPolicyBlocked);
    }
    return true;
  }

  if (!is_human && !is_owner) {
    return fail("Task space belongs to another principal",
                ipc::kErrTaskSpaceUnavailable);
  }

  if (op == SpaceOp::kSelect || op == SpaceOp::kRead) {
    return true;
  }

  if (is_human && (op == SpaceOp::kClose || op == SpaceOp::kSetPolicy ||
                   op == SpaceOp::kHandOff || op == SpaceOp::kComplete)) {
    return true;
  }

  if (space->ownership != "agent") {
    const std::string err_code = space->ownership == "agentDelegatedToUser"
                                     ? ipc::kErrTaskSpaceUserInControl
                                     : ipc::kErrTaskSpaceInactive;
    const std::string err_msg =
        space->ownership == "agentDelegatedToUser"
            ? (space->user_control_reason.empty()
                   ? std::string(ipc::kReasonManualTakeover)
                   : space->user_control_reason)
            : std::string("Task space is owned by the user");
    return fail(err_msg, err_code);
  }

  if (!is_human && !space->lease_deadline.is_null() &&
      base::TimeTicks::Now() > space->lease_deadline) {
    return fail("Task space lease expired", ipc::kErrTaskSpaceInactive);
  }

  return true;
}

bool EgoShellHost::CheckAgentControl(WinNamedPipeServer::ClientId client_id,
                                     const base::Value* id_value,
                                     const TaskSpaceEntry* space,
                                     bool is_cdp) {
  return AuthorizeSpace(client_id, id_value, space, SpaceOp::kOperate, is_cdp);
}

base::ListValue EgoShellHost::BuildTabList(TaskSpaceEntry* space) {
  SyncTabsFromEmbedder(space);
  PruneDeadTabs(space);
  content::WebContents* active_wc =
      window_ops_.get_active_web_contents
          ? window_ops_.get_active_web_contents.Run(space->id)
          : nullptr;
  base::ListValue arr;
  for (size_t i = 0; i < space->tabs.size(); ++i) {
    content::WebContents* wc = space->tabs[i].web_contents.get();
    if (!wc) {
      continue;
    }
    const bool is_active =
        active_wc ? (wc == active_wc) : (i + 1 == space->tabs.size());
    arr.Append(BuildTabDescriptor(wc, space->tabs[i].target_id, is_active,
                                  static_cast<int>(i)));
  }
  return arr;
}

// static
void EgoShellHost::RefreshRecentTabTitles(TaskSpaceEntry* space) {
  if (!space) {
    return;
  }
  space->recent_tab_titles.clear();
  for (const auto& tab : space->tabs) {
    if (!tab.web_contents) {
      continue;
    }
    const std::string title = base::UTF16ToUTF8(tab.web_contents->GetTitle());
    if (!title.empty()) {
      space->recent_tab_titles.push_back(title);
      if (space->recent_tab_titles.size() >= 8u) {
        break;
      }
    }
  }
}

// static
void EgoShellHost::PruneDeadTabs(TaskSpaceEntry* space) {
  std::erase_if(space->tabs, [](const TabEntry& t) { return !t.web_contents; });
}

}  // namespace ego_native
