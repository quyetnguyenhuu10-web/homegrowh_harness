#pragma once

#include <nlohmann/json_fwd.hpp>
#include <string>
#include <string_view>

namespace sessions_v2::model_text
{
// The worker's existing modelText is authoritative over generic formatting.
bool has_native_model_text(const nlohmann::json& result);
// The caller owns the original tool result. Only the provider-facing copy
// uses these projections. Each registered tool has its own implementation.
std::string for_tool(std::string_view name, const nlohmann::json& result);
// Direct bootstrap and Host tool calls are projected by their real name.
// Returns false when the name has no dedicated standalone projection.
bool project_named(std::string_view name, nlohmann::json& message);

} // namespace sessions_v2::model_text
