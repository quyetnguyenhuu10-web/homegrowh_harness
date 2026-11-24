#include "execute_extensions.shared_leaf.h"

namespace sessions_v2::detail
{
bool trusted_external_tool(const std::string& name)
{
    return name == "ExtensionDeploy" || name == "ExtensionList" || name == "ExtensionOpen" ||
           name == "SendMessage" || name == "ListConversations";
}

bool requires_staged_external_result(const std::string& name)
{
    return name == "ExtensionDeploy" || name == "ExtensionList" || name == "ExtensionOpen";
}

bool execute_mixes_extensions(const nlohmann::json& call)
{
    if (!call.is_object() || !call.contains("function") || !call.at("function").is_object() ||
        call.at("function").value("name", std::string{}) != "Execute")
        return false;
    const auto args =
        nlohmann::json::parse(call.at("function").value("arguments", std::string{}), nullptr, false);
    if (!args.is_object() || !args.contains("calls") || !args.at("calls").is_array())
        return false;
    bool extension = false;
    bool ordinary = false;
    for (const auto& item : args.at("calls"))
    {
        if (!item.is_object() || !item.contains("tool") || !item.at("tool").is_string())
            continue;
        const auto& tool = item.at("tool").get_ref<const std::string&>();
        if (trusted_external_tool(tool))
            extension = true;
        else
            ordinary = true;
    }
    return extension && ordinary;
}

std::vector<std::string> execute_extension_names(const nlohmann::json& call)
{
    std::vector<std::string> names;
    if (!call.is_object() || !call.contains("function") || !call.at("function").is_object() ||
        call.at("function").value("name", std::string{}) != "Execute")
        return names;
    const auto args =
        nlohmann::json::parse(call.at("function").value("arguments", std::string{}), nullptr, false);
    if (!args.is_object() || !args.contains("calls") || !args.at("calls").is_array())
        return names;
    for (const auto& item : args.at("calls"))
        if (item.is_object() && item.contains("tool") && item.at("tool").is_string())
        {
            const auto name = item.at("tool").get<std::string>();
            if (trusted_external_tool(name))
                names.push_back(name);
        }
    return names;
}
} // namespace sessions_v2::detail
