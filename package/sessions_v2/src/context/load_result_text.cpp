#include "load_result_text.h"

#include <nlohmann/json.hpp>
#include <string>

namespace sessions_v2::detail
{
bool project_load_result_for_model(std::string_view name, nlohmann::json& message)
{
    if (name != "ToolCatalog" && name != "Load" && name != "LoadTool" && name != "LoadMcp")
        return false;
    if (!message.is_object() || message.value("role", std::string{}) != "tool" ||
        !message.contains("content") || !message.at("content").is_string())
        return false;
    const auto original =
        nlohmann::json::parse(message.at("content").get_ref<const std::string&>(), nullptr, false);
    if (!original.is_object())
        return false; // Already text-projected or invalid.

    // Full JSON schema, not a summary or a second normalized definition.
    // The status and any errors also remain available to the model.
    message["content"] = std::string(name) + "\nFull result and tool schemas (JSON):\n" +
                         original.dump(2, ' ', false, nlohmann::json::error_handler_t::replace) + "\n";
    return true;
}
} // namespace sessions_v2::detail
