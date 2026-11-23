#pragma once
#include <native/error.shared_leaf.h>
#include <tool_dispatcher_mcp_hub_connector.contract.h>
namespace tool_dispatcher::native {
Result<nlohmann::json> mcp_exchange(const std::string& endpoint, const std::string& address,
    nlohmann::json request, std::uint32_t timeout_ms, std::stop_token cancelled,
    McpHubConnector connect);
}
