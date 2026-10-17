#include "append_tool_result.h"

#include <nlohmann/json.hpp>
#include <utility>

namespace sessions_v2::detail
{
    void append_tool_result(nlohmann::json& current, nlohmann::json&& tool_result)
    {
        current.at("messages").push_back(std::move(tool_result));
    }
}
