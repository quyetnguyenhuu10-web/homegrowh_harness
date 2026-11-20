#pragma once
#include <nlohmann/json.hpp>
#include <cstdint>
#include <set>
#include <string>
#include <string_view>
#include <context/tool_result_projection.h>

namespace sessions_v2::detail
{
struct SessionData;
struct HandledToolCall;
using ModelResultFormatter = std::string (*)(std::string_view, const nlohmann::json&);
HandledToolCall execute_batch(SessionData& data, const nlohmann::json& provider_call, std::uint64_t turn_id,
                              std::uint64_t tool_index,
                              const std::set<std::uint64_t>& permitted_children,
                              ModelResultFormatter format_model_result,
                              ToolResultProjector project_tool_result);
} // namespace sessions_v2::detail
