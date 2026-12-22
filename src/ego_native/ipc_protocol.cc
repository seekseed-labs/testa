// Copyright (c) my-ego contributors.
// Wire Protocol v1 framing encoder/decoder (4-byte uint32 LE + UTF-8 JSON).

#include "ipc_protocol.h"

#include <algorithm>
#include <cstddef>

namespace ego_native::ipc {

namespace {

uint32_t ReadUInt32LE(const std::vector<uint8_t>& buf, size_t offset) {
  return static_cast<uint32_t>(buf[offset]) |
         (static_cast<uint32_t>(buf[offset + 1]) << 8) |
         (static_cast<uint32_t>(buf[offset + 2]) << 16) |
         (static_cast<uint32_t>(buf[offset + 3]) << 24);
}

}  // namespace

bool EncodeFrame(std::string_view json_payload,
                 std::vector<uint8_t>* out_frame) {
  if (!out_frame || json_payload.empty() ||
      json_payload.size() > static_cast<size_t>(kMaxFrameBytes)) {
    return false;
  }
  const uint32_t payload_len = static_cast<uint32_t>(json_payload.size());
  out_frame->clear();
  out_frame->reserve(kFrameHeaderBytes + payload_len);
  out_frame->push_back(static_cast<uint8_t>(payload_len & 0xFFu));
  out_frame->push_back(static_cast<uint8_t>((payload_len >> 8) & 0xFFu));
  out_frame->push_back(static_cast<uint8_t>((payload_len >> 16) & 0xFFu));
  out_frame->push_back(static_cast<uint8_t>((payload_len >> 24) & 0xFFu));
  for (char ch : json_payload) {
    out_frame->push_back(static_cast<uint8_t>(ch));
  }
  return true;
}

bool EncodeFrame(std::string_view json_payload, std::string* out_frame) {
  if (!out_frame || json_payload.empty() ||
      json_payload.size() > static_cast<size_t>(kMaxFrameBytes)) {
    return false;
  }
  const uint32_t payload_len = static_cast<uint32_t>(json_payload.size());
  out_frame->clear();
  out_frame->reserve(kFrameHeaderBytes + payload_len);
  out_frame->push_back(static_cast<char>(payload_len & 0xFFu));
  out_frame->push_back(static_cast<char>((payload_len >> 8) & 0xFFu));
  out_frame->push_back(static_cast<char>((payload_len >> 16) & 0xFFu));
  out_frame->push_back(static_cast<char>((payload_len >> 24) & 0xFFu));
  out_frame->append(json_payload);
  return true;
}

bool EncodeTaggedFrame(uint8_t tag,
                       std::string_view payload,
                       std::string* out_frame) {
  if (!out_frame || payload.empty() ||
      payload.size() + 1u > static_cast<size_t>(kMaxFrameBytes)) {
    return false;
  }
  const uint32_t body_len = static_cast<uint32_t>(payload.size() + 1u);
  out_frame->clear();
  out_frame->reserve(kFrameHeaderBytes + body_len);
  out_frame->push_back(static_cast<char>(body_len & 0xFFu));
  out_frame->push_back(static_cast<char>((body_len >> 8) & 0xFFu));
  out_frame->push_back(static_cast<char>((body_len >> 16) & 0xFFu));
  out_frame->push_back(static_cast<char>((body_len >> 24) & 0xFFu));
  out_frame->push_back(static_cast<char>(tag));
  out_frame->append(payload);
  return true;
}

FrameDecoder::FrameDecoder(uint32_t max_frame_bytes)
    : max_frame_bytes_(max_frame_bytes == 0 ? kMaxFrameBytes
                                            : max_frame_bytes) {}

FrameDecoder::~FrameDecoder() = default;

bool FrameDecoder::Push(std::span<const uint8_t> data,
                        std::vector<std::string>* out_frames,
                        std::string* out_error) {
  if (!out_frames) {
    if (out_error) *out_error = "out_frames pointer is null";
    return false;
  }

  if (!data.empty()) {
    buffer_.insert(buffer_.end(), data.begin(), data.end());
  }

  while (true) {
    const size_t avail = buffered_bytes();
    if (!has_expected_length_) {
      if (avail < kFrameHeaderBytes) {
        break;
      }
      const uint32_t frame_len = ReadUInt32LE(buffer_, read_offset_);
      read_offset_ += kFrameHeaderBytes;
      if (frame_len == 0 || frame_len > max_frame_bytes_) {
        if (out_error) {
          *out_error = "Invalid IPC frame length: " +
                       std::to_string(frame_len) + " (max " +
                       std::to_string(max_frame_bytes_) + ")";
        }
        Reset();
        return false;
      }
      expected_length_ = frame_len;
      has_expected_length_ = true;
    }

    if (buffered_bytes() < static_cast<size_t>(expected_length_)) {
      break;
    }

    std::string payload(expected_length_, '\0');
    for (size_t i = 0; i < expected_length_; ++i) {
      payload[i] = static_cast<char>(buffer_[read_offset_ + i]);
    }
    out_frames->push_back(std::move(payload));
    read_offset_ += expected_length_;
    expected_length_ = 0;
    has_expected_length_ = false;
  }

  CompactIfNeeded();
  return true;
}

void FrameDecoder::Reset() {
  buffer_.clear();
  read_offset_ = 0;
  has_expected_length_ = false;
  expected_length_ = 0;
}

void FrameDecoder::CompactIfNeeded() {
  if (read_offset_ == 0) {
    return;
  }
  if (read_offset_ >= buffer_.size()) {
    buffer_.clear();
    read_offset_ = 0;
    return;
  }
  // Reclaim consumed prefix once it exceeds 64 KiB or half the buffer.
  if (read_offset_ >= 65536u || read_offset_ * 2 >= buffer_.size()) {
    buffer_.erase(buffer_.begin(),
                  buffer_.begin() + static_cast<std::ptrdiff_t>(read_offset_));
    read_offset_ = 0;
  }
}

}  // namespace ego_native::ipc
