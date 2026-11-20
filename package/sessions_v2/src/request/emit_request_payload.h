#pragma once

#include <cstdint>
#include <string_view>
#include <nlohmann/json.hpp>
#include <event_port>

namespace sessions_v2::detail
{
using EmitRequestPort = event_port::Result<event_port::EventPtr> (*)(event_port::Emit&&);
// Best-effort diagnostic only. The initial current/history is already in
// session_config; later bodies contain only the new current messages.
void emit_request_payload(std::uint64_t turn_id, std::string_view loop_id, const nlohmann::json& new_messages,
                          bool initial_request, EmitRequestPort emit_port) noexcept;
} // namespace sessions_v2::detail
