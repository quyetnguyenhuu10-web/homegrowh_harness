#pragma once

#include <nlohmann/json_fwd.hpp>

namespace sessions_v2::model_text
{
// Pure content classification: no renderer, provider state or tool dispatch.
bool contains_image(const nlohmann::json& content);
} // namespace sessions_v2::model_text
