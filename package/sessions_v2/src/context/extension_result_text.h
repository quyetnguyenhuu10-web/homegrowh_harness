#pragma once

#include <nlohmann/json_fwd.hpp>
#include <string_view>

namespace sessions_v2::detail
{
    // Convert an Extension Host result into model-only text. Returns false for
    // other tools, malformed content and already-projected plain text. The
    // original result/event must be emitted BEFORE applying this to its copy.
    bool project_extension_result_for_model(std::string_view name, nlohmann::json& message);
}
