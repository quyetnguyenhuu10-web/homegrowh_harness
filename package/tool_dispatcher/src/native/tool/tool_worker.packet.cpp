#include "tool_worker.packet.h"
#include <utility>

namespace tool_dispatcher::native
{
void append_tool_worker_packets(std::string& partial, std::deque<nlohmann::json>& packets,
                                std::string_view chunk)
{
    partial.append(chunk);
    for (auto newline = partial.find('\n'); newline != std::string::npos; newline = partial.find('\n'))
    {
        auto packet = nlohmann::json::parse(partial.substr(0, newline));
        partial.erase(0, newline + 1);
        if (!packet.is_object())
            tool_worker_packet_error("Tool runtime packet must be an object", {{"packet", packet}});
        packets.push_back(std::move(packet));
    }
}

} // namespace tool_dispatcher::native
