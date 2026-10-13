#pragma once

#include <session_v2>

namespace sessions_v2::detail
{
    sessions_v2::Result<nlohmann::json> build_transcript(const nlohmann::json& message);
}
