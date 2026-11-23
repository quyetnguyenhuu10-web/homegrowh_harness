#pragma once

#include <tool_dispatcher_error.contract.h>
#include <tool_dispatcher_event_port_capabilities.contract.h>
#include <nlohmann/json.hpp>

#include <cstdint>
#include <memory>
#include <string>

namespace tool_dispatcher
{
struct ToolExecutor;

// Tool execution is owned locally by the resident dispatcher process.
// These are not Session APIs and no Session library is linked.
std::shared_ptr<ToolExecutor> open_tool_executor(const nlohmann::json& init,
                                                native::EventPortCapabilities port);
nlohmann::json execute_tool_executor(ToolExecutor& executor, const nlohmann::json& canonical_call,
                                     bool trusted_unsandboxed);
nlohmann::json exchange_mcp_tool_executor(ToolExecutor& executor, const nlohmann::json& packet,
                                          const std::string& endpoint, const std::string& address,
                                          std::uint32_t timeout_ms);
void finish_tool_executor(ToolExecutor& executor);
void reconfigure_tool_executor(ToolExecutor& executor, const nlohmann::json& policy);
}
