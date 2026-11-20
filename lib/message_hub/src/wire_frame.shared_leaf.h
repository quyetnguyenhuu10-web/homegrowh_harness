#pragma once
#include <message_hub/detail/frame_contract.h>

namespace message_hub::detail
{
// V1: uint32 LE length prefix, followed by an explicitly typed binary body.
// The application payload is opaque; Message Hub never interprets CBOR.
inline constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;
Result<Bytes> encode_frame(const Frame& frame);
Result<Frame> decode_frame(std::span<const std::uint8_t> frame);
} // namespace message_hub::detail
