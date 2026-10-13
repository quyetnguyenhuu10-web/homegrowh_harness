#pragma once

#include <exception>
#include <string_view>

#include <nlohmann/json.hpp>
#include <session_v2>
#include <session_v2>

namespace sessions_v2_runtime
{
    const char* provider_name(sessions_v2::TransportProvider value) noexcept;
    const char* session_state_name(sessions_v2::SessionState state) noexcept;

    nlohmann::json usage_json(
        const sessions_v2::RequestUsage& usage);
    nlohmann::json error_json(
        std::exception_ptr error,
        std::string_view operation = "error_json");
}
