#include "tool_result_projection.h"
#include "project_tool_result_for_model.h"

#include <error/error.shared_leaf.h>
#include <model_protocol>

#include <utility>

namespace sessions_v2::detail
{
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
