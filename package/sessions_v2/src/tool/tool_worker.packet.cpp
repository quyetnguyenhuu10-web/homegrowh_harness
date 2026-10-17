#include "tool_worker.packet.h"
#include <error/error.shared_leaf.h>

#include <utility>

namespace sessions_v2::detail
{
    namespace
    {
        [[noreturn]] void packet_error(const char* message, nlohmann::json&& data)
        {
            throw ErrorException(Error{
                "sessions_v2", "tool_worker", "protocol_error", message,
                {std::move(data)}, {}
            });
        }
    }

    void append_tool_worker_packets(std::string& partial,
        std::deque<nlohmann::json>& packets, std::string_view chunk)
    {
        partial.append(chunk);
        for (auto newline = partial.find('\n'); newline != std::string::npos;
            newline = partial.find('\n'))
        {
            auto packet = nlohmann::json::parse(partial.substr(0, newline));
            partial.erase(0, newline + 1);
            if (!packet.is_object())
                packet_error("Tool runtime packet must be an object", {{"packet", packet}});
            packets.push_back(std::move(packet));
        }
    }

    void validate_tool_worker_packet(const nlohmann::json& packet,
        std::uint64_t command_id, const nlohmann::json& call)
    {
        if (packet.value("command_id", nlohmann::json()) != command_id
            || !packet.contains("tool_call") || !packet.at("tool_call").is_object()
            || !packet.contains("result") || !packet.at("result").is_object())
            packet_error("Tool result does not match the approved command",
                {{"command_id", command_id}, {"packet", packet}});
        const auto& canonical = packet.at("tool_call");
        if (!canonical.contains("id") || !canonical.at("id").is_string()
            || canonical.at("id") != call.at("id")
            || canonical.at("function").at("name") != call.at("function").at("name")
            || packet.at("result").value("tool_call_id", nlohmann::json()) != canonical.at("id"))
            packet_error("Tool result call id does not match the canonical call",
                {{"command_id", command_id}, {"packet", packet}});
    }
}
