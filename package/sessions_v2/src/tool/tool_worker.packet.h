#pragma once

#include <cstdint>
#include <deque>
#include <string>
#include <string_view>
#include <nlohmann/json.hpp>
#include "packet_identity.shared_leaf.h"

namespace sessions_v2::detail
{
// One JSONL transport operation: preserve incomplete bytes across writes
// and deliver only complete canonical objects to the worker's owner queue.
void append_tool_worker_packets(std::string& partial, std::deque<nlohmann::json>& packets,
                                std::string_view chunk);

} // namespace sessions_v2::detail
