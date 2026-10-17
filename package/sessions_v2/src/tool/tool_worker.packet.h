#pragma once

#include <cstdint>
#include <deque>
#include <string>
#include <string_view>
#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    // One JSONL transport operation: preserve incomplete bytes across writes
    // and deliver only complete canonical objects to the worker's owner queue.
    void append_tool_worker_packets(std::string& partial,
        std::deque<nlohmann::json>& packets, std::string_view chunk);

    // Enforce the one-command/one-result wire identity before the public
    // ToolWorker releases a packet to the approved caller.
    void validate_tool_worker_packet(const nlohmann::json& packet,
        std::uint64_t command_id, const nlohmann::json& call);
}
