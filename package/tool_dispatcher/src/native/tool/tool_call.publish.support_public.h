#pragma once

#include <nlohmann/json.hpp>
#include <tool_dispatcher_event_port_capabilities.contract.h>

#include <string>

namespace tool_dispatcher::native
{
struct HandledToolCall;

// Publish the canonical call/result event pair as one Session-owned
// operation. The caller retains the emitted-call ledger and completion
// authority; this function preserves the exact event ordering.
void publish_tool_events(const EventPortCapabilities& port, const HandledToolCall& handled, const nlohmann::json& origin,
                         const std::string& call_id);
} // namespace tool_dispatcher::native
