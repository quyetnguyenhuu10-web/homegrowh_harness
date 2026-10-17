#pragma once
#include <message_hub/message_hub.h>

namespace message_hub::detail {
// V1: uint32 LE length prefix, followed by an explicitly typed binary body.
// The application payload is opaque; Message Hub never interprets CBOR.
enum class FrameKind : std::uint8_t { command = 1, result = 2, data = 3, receipt = 4, ready = 5 };
enum class Operation : std::uint8_t {
    none = 0, register_address = 1, send = 2, unregister_address = 3,
    ack = 4, receive = 5, close = 6
};
struct Frame {
    FrameKind kind = FrameKind::command;
    Operation operation = Operation::none;
    std::uint64_t request_id = 0;
    bool ok = true;
    std::string address;
    std::string handle;
    std::string reply_address;
    std::string message_id;
    std::string status;
    Bytes payload;
    std::int64_t timeout_ms = -1;
    std::uint32_t workers = 0;
    std::optional<Error> error;
};
inline constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;
Result<Bytes> encode_frame(const Frame& frame);
Result<Frame> decode_frame(std::span<const std::uint8_t> frame);
} // namespace message_hub::detail
