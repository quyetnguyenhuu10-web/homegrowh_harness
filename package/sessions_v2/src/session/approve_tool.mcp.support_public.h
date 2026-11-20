#pragma once
#include <nlohmann/json.hpp>
namespace sessions_v2::detail
{
struct SessionData;
struct HandledToolCall;
bool approve_mcp_tool(SessionData& data, const nlohmann::json& call, HandledToolCall& handled,
                      const nlohmann::json* provider_call = nullptr);
} // namespace sessions_v2::detail
