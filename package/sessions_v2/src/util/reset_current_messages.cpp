#include "reset_current_messages.h"

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    void reset_current_messages(nlohmann::json& current)
    {
        current = {{"messages", nlohmann::json::array()}};
    }
}
