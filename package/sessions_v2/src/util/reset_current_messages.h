#pragma once

#include <nlohmann/json_fwd.hpp>

namespace sessions_v2::detail
{
    void reset_current_messages(nlohmann::json& current);
}
