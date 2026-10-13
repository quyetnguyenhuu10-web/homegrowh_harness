#pragma once

#include <exception>
#include <string_view>

#include <nlohmann/json.hpp>
#include <session_contract.h>
#include <session>

namespace sessions_runtime
{
    const char* provider_name(sessions::TransportProvider value) noexcept;
    const char* session_state_name(sessions::SessionState state) noexcept;

    nlohmann::json usage_json(
        const sessions::RequestUsage& usage);
    nlohmann::json error_json(
        std::exception_ptr error,
        std::string_view operation = "error_json");
}
