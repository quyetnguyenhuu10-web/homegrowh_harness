#include "packet_identity.shared_leaf.h"

#include <session_v2>
#include <utility>

namespace sessions_v2::detail
{
[[noreturn]] void tool_worker_packet_error(const char* message, nlohmann::json&& data)
{
    throw ErrorException(
        Error{"sessions_v2", "tool_worker", "protocol_error", message, {std::move(data)}, {}});
}

void validate_tool_worker_packet(const nlohmann::json& packet, std::uint64_t command_id,
                                 const nlohmann::json& call)
{
    if (packet.value("command_id", nlohmann::json()) != command_id || !packet.contains("tool_call") ||
        !packet.at("tool_call").is_object() || !packet.contains("result") || !packet.at("result").is_object())
        tool_worker_packet_error("Tool result does not match the approved command",
                                 {{"command_id", command_id}, {"packet", packet}});
    const auto& canonical = packet.at("tool_call");
    if (!canonical.contains("id") || !canonical.at("id").is_string() || canonical.at("id") != call.at("id") ||
        canonical.at("function").at("name") != call.at("function").at("name") ||
        packet.at("result").value("tool_call_id", nlohmann::json()) != canonical.at("id"))
        tool_worker_packet_error("Tool result call id does not match the canonical call",
                                 {{"command_id", command_id}, {"packet", packet}});
}
} // namespace sessions_v2::detail
