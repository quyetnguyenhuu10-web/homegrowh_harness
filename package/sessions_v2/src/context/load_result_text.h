#pragma once
#include <nlohmann/json_fwd.hpp>
#include <string_view>

namespace sessions_v2::detail
{
// Only the model-context copy is projected. The original result event
// remains structured JSON for UI and DB; no schema fields are discarded.
bool project_load_result_for_model(std::string_view name, nlohmann::json& message);
} // namespace sessions_v2::detail
