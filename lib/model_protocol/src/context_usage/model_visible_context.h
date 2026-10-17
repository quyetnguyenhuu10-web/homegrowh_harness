#pragma once
#include <nlohmann/json_fwd.hpp>

namespace model_protocol::context_usage::detail
{
    nlohmann::json model_visible_context(const nlohmann::json& body);
}
