#pragma once

#include <nlohmann/json.hpp>
#include <session_v2>
#include <model_protocol>

#include <string>
#include <string_view>

namespace sessions_v2::detail
{
// Request Public selects the canonical provider transport and usage DSL.
// Wire parsing receives one immutable pair of exact capability functions.
struct WireRequestPort
{
    model_protocol::Result<void> (*send_provider)(const std::string&, std::string_view,
        const nlohmann::json&, model_protocol::endpoint_client::EventSink,
        const model_protocol::endpoint_client::RequestHeaders&) = nullptr;
    model_protocol::Result<nlohmann::json> (*evaluate)(const nlohmann::json&, std::string_view,
        const nlohmann::json&) = nullptr;
    model_protocol::Result<nlohmann::json> (*convert_history)(const nlohmann::json&, std::string_view,
        const nlohmann::json&) = nullptr;
};
// Session adapter: generic HTTP/SSE transport with explicit, immutable
// request protocol. Returns the existing usage representation until the
// public Session usage wire contract is migrated separately. loop_id is
// native-owned transport correlation, never a body option or cache key.
sessions_v2::Result<sessions_v2::RequestUsage>
send_wire_request(sessions_v2::TransportProvider usage_provider, const std::string& url,
                  std::string_view authorization, const nlohmann::json& body,
                  const nlohmann::json& request_protocol, sessions_v2::EventSink downstream,
                  std::string_view loop_id, WireRequestPort port);
} // namespace sessions_v2::detail
