#pragma once

#include <nlohmann/json_fwd.hpp>

namespace sessions_v2::detail
{
    void append_messages(nlohmann::json& destination, const nlohmann::json& source);
}
