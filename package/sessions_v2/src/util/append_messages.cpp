#include "append_messages.h"

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    void append_messages(nlohmann::json& destination, const nlohmann::json& source)
    {
        if (source.empty()) return;
        if (source.is_array())
        {
            for (const auto& message : source) destination.push_back(message);
            return;
        }
        destination.push_back(source);
    }
}
