#pragma once

// @shared-leaf-reason: JSONL ToolWorker and resident Computer Use Hub share
// the same canonical command/result identity validation semantics. This pure
// protocol primitive owns no worker, process, transport, cancellation or retry.
// @shared-leaf-alternatives: Importing the JSONL framing leaf into Computer
// Use couples independent transports; duplicating validation risks differing
// command IDs and structured protocol errors.

#include <nlohmann/json.hpp>
#include <cstdint>

namespace tool_dispatcher::native
{
[[noreturn]] void tool_worker_packet_error(const char* message, nlohmann::json&& data);
void validate_tool_worker_packet(const nlohmann::json& packet, std::uint64_t command_id,
                                 const nlohmann::json& call);
} // namespace tool_dispatcher::native
