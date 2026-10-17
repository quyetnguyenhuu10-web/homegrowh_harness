#include "append_tool_call.h"

#include <nlohmann/json.hpp>
#include <utility>

namespace sessions_v2::detail
{
    void append_tool_call(nlohmann::json& current, nlohmann::json&& tool_call)
    {
        auto& messages = current.at("messages");
        if (!messages.empty() && messages.back().is_object()
            && messages.back().value("role", "") == "assistant"
            && messages.back().contains("tool_calls")
            && messages.back().at("tool_calls").is_array())
        {
            messages.back().at("tool_calls").push_back(std::move(tool_call));
            return;
        }
        messages.push_back({
            {"role", "assistant"},
            {"tool_calls", nlohmann::json::array({std::move(tool_call)})}
        });
    }
}
