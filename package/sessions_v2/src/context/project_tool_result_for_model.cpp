#include "project_tool_result_for_model.h"

#include <error/error.shared_leaf.h>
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
        if (content == message.end()) return;
        const auto project_text = [&](nlohmann::json& text) {
            auto projected = model_protocol::tool_results::project(
                rules, text.get_ref<const std::string&>());
            if (!projected)
                throw ErrorException(convert_error<Error>(std::move(*projected.error)));
            text = std::move(*projected.value);
        };
        if (content->is_string())
        {
            project_text(*content);
            return;
        }
        if (!content->is_array()) return;
        // Multimodal tool content is a mixed array. Project its textual JSON
        // metadata with the same DSL, but never stringify input_image: the
        // provider still needs real image bytes to perform visual reasoning.
        for (auto& part : *content)
        {
            if (!part.is_object()) continue;
            const auto kind = part.find("type");
            if (kind == part.end() || !kind->is_string()
                || (*kind != "input_text" && *kind != "text")) continue;
            auto text = part.find("text");
            if (text != part.end() && text->is_string())
                project_text(*text);
        }
    }
}
