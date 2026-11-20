#include "tool_result_projection.h"

#include <nlohmann/json.hpp>
#include <error/error.shared_leaf.h>
#include <stdexcept>
#include <string>
#include <utility>

namespace sessions_v2::detail
{
// The history projection owner needs only the structural predicate here.
// Pair-by-ID and provider-defined text rules remain at the Public boundary.
bool is_projectable_tool_result(const nlohmann::json& message)
{
    return message.is_object() && message.value("role", std::string{}) == "tool" &&
           message.contains("tool_call_id") && message.at("tool_call_id").is_string();
}

// Single tool-result projection leaf: the Public owner supplies the canonical
// provider DSL, and this leaf preserves image entries without serialization.
void project_tool_result_for_model(
    nlohmann::json& message, const nlohmann::json& rules, ToolResultProjector project)
{
    if (!project) throw std::invalid_argument("Tool result projector is required");
    if (!message.is_object())
        return;
    const auto role = message.find("role");
    if (role == message.end() || !role->is_string() ||
        role->get_ref<const std::string&>() != "tool")
        return;
    const auto content = message.find("content");
    if (content == message.end()) return;
    const auto project_text = [&](nlohmann::json& text) {
        auto projected = project(rules, text.get_ref<const std::string&>());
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
    // The provider still needs real image bytes, never stringify image parts.
    for (auto& part : *content)
    {
        if (!part.is_object()) continue;
        const auto kind = part.find("type");
        if (kind == part.end() || !kind->is_string() ||
            (*kind != "input_text" && *kind != "text")) continue;
        auto text = part.find("text");
        if (text != part.end() && text->is_string())
            project_text(*text);
    }
}
} // namespace sessions_v2::detail
