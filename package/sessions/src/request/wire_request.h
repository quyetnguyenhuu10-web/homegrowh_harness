#pragma once

#include <nlohmann/json.hpp>
#include <session_contract.h>

#include <string>
#include <string_view>

namespace sessions::detail
{
    // Session adapter: generic HTTP/SSE transport with explicit, immutable
    // request protocol. Returns the existing usage representation until the
    // public Session usage wire contract is migrated separately.
    sessions::Result<sessions::RequestUsage> send_wire_request(
        sessions::TransportProvider usage_provider,
        const std::string& url,
        std::string_view authorization,
        const nlohmann::json& body,
        const nlohmann::json& request_protocol,
        sessions::EventSink downstream);
}
