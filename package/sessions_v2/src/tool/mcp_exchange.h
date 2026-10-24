#pragma once
#include <session_v2>
namespace sessions_v2::detail {
Result<nlohmann::json> mcp_exchange(const std::string& endpoint, const std::string& address,
    nlohmann::json request, std::uint32_t timeout_ms, std::stop_token cancelled);
}
