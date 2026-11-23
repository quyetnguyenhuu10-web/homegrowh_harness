#pragma once

#include <message_hub/message_hub.h>
#include <nlohmann/json.hpp>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace tool_dispatcher::native
{

// Transport constants are shared between sender and receiver, whereas
// framing/validation executes in one owned implementation unit.
inline constexpr std::size_t terminal_reply_chunk_bytes = 8 * 1024 * 1024;
inline constexpr std::size_t terminal_reply_max_bytes = 256 * 1024 * 1024;

message_hub::Result<std::string>
send_terminal_reply(message_hub::Client& sender, const std::string& address, const nlohmann::json& reply,
                    std::optional<std::string> delivery_address = std::nullopt);

class TerminalReplyAssembler final
{
  public:
    explicit TerminalReplyAssembler(std::string request_id);

    // Nullopt means more Hub messages are required. Exactly one CBOR decode
    // is performed after all chunks have arrived and passed validation.
    [[nodiscard]] std::optional<nlohmann::json> accept(std::span<const std::uint8_t> payload);

  private:
    std::string request_id_;
    std::vector<std::uint8_t> data_;
    std::size_t total_bytes_ = 0;
    std::size_t next_index_ = 0;
    bool started_ = false;
};

} // namespace tool_dispatcher::native
