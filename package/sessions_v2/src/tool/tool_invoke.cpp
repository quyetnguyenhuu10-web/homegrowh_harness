#include "tool_invoke.h"

namespace sessions_v2::detail
{
// ToolInvoke is a stable provider-facing envelope. Only the original
// data subtree becomes the target tool's arguments. Tool schemas and
// permission policies remain owned by the trusted Session catalog.
std::optional<nlohmann::json> resolve_tool_invoke(const nlohmann::json& call, const nlohmann::json& groups,
                                                  const std::set<std::string>& enabled,
                                                  const nlohmann::json& mcp, std::string& reason)
{
    using json = nlohmann::json;
    const auto& function = call.at("function");
    if (function.at("name") != "ToolInvoke")
        return call;
    const auto args = json::parse(function.value("arguments", std::string()), nullptr, false);
    if (!args.is_object() || args.size() != 2 || !args.contains("tool") || !args.at("tool").is_string() ||
        !args.contains("data") || !args.at("data").is_object())
    {
        reason = "ToolInvoke expects exactly tool:string and data:object";
        return std::nullopt;
    }
    const auto name = args.at("tool").get<std::string>();
    if (name.empty() || name == "ToolInvoke" || name == "LoadTool" || name == "LoadMcp" ||
        name == "ListMcp" || name == "RequestWorkspaceAccess")
    {
        reason = "ToolInvoke cannot dispatch a bootstrap or privileged manager";
        return std::nullopt;
    }
    bool known = mcp.is_object() && mcp.contains(name);
    if (groups.is_object())
        for (auto it = groups.begin(); it != groups.end(); ++it)
        {
            if (!enabled.contains(it.key()))
                continue;
            for (const auto& definition : it.value())
                if (definition.at("function").at("name") == name)
                    known = true;
        }
    if (!known)
    {
        reason = "Requested tool is not in an enabled native group or loaded MCP server";
        return std::nullopt;
    }
    auto inner = call;
    inner["function"]["name"] = name;
    inner["function"]["arguments"] = args.at("data").dump();
    return inner;
}

std::string effective_tool_name(const nlohmann::json& call)
{
    const auto name = call.at("function").at("name").get<std::string>();
    if (name != "ToolInvoke")
        return name;
    const auto args =
        nlohmann::json::parse(call.at("function").value("arguments", std::string()), nullptr, false);
    return args.is_object() && args.contains("tool") && args.at("tool").is_string()
               ? args.at("tool").get<std::string>()
               : std::string();
}
} // namespace sessions_v2::detail
