#pragma once

#include <nlohmann/json.hpp>
#include <session_v2>

#include <string>
#include <string_view>

namespace sessions_v2::detail
{
    // Session adapter: generic HTTP/SSE transport with explicit, immutable
    // request protocol. Returns the existing usage representation until the
    // public Session usage wire contract is migrated separately.
    sessions_v2::Result<sessions_v2::RequestUsage> send_wire_request(
        sessions_v2::TransportProvider usage_provider,
        const std::string& url,
        std::string_view authorization,
        const nlohmann::json& body,
        const nlohmann::json& request_protocol,
        sessions_v2::EventSink downstream);
}
