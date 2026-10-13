#include "tool_result_projection.h"

#include <error/error.h>
#include <model_protocol>

#include <string>
#include <utility>

namespace sessions_v2::detail
{
    void project_tool_result_for_model(
        nlohmann::json& message, const nlohmann::json& rules)
    {
        if (!message.is_object())
            return;
        const auto role = message.find("role");
        if (role == message.end() || !role->is_string()
            || role->get_ref<const std::string&>() != "tool")
            return;
        const auto content = message.find("content");
        if (content == message.end() || !content->is_string())
            return;
        auto projected = model_protocol::tool_results::project(
            rules, content->get_ref<const std::string&>());
        if (!projected)
            throw ErrorException(convert_error<Error>(std::move(*projected.error)));
        *content = std::move(*projected.value);
    }

    void project_tool_messages_for_model(
        nlohmann::json& messages, const nlohmann::json& rules)
    {
        auto checked = model_protocol::tool_results::validate(rules);
        if (!checked)
            throw ErrorException(convert_error<Error>(std::move(*checked.error)));
        if (!messages.is_array())
            return;
        for (auto& message : messages)
            project_tool_result_for_model(message, rules);
    }
}
