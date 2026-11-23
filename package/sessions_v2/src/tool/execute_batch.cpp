#include "execute_batch.h"
#include <algorithm>

namespace sessions_v2::detail
{
bool execute_has_extensions(const std::vector<ExecuteItem>& calls);
// Pure validation + routing against the trusted native/MCP catalog.
// Only the caller's data subtree becomes the native tool arguments.
std::optional<std::vector<ExecuteItem>> resolve_execute(const nlohmann::json& provider_call,
                                                        const nlohmann::json& groups,
                                                        const nlohmann::json& mcp, std::string& reason)
{
    using json = nlohmann::json;
    const auto args =
        json::parse(provider_call.at("function").value("arguments", std::string()), nullptr, false);
    if (!args.is_object() || args.size() != 2 || !args.contains("calls") || !args.at("calls").is_array() ||
        args.at("calls").empty() || args.at("calls").size() > 64 ||
        !args.contains("statusMessage") || !args.at("statusMessage").is_string())
    {
        reason = "Execute requires exactly statusMessage:string and calls:array with 1..64 entries";
        return std::nullopt;
    }
    // The public provider schema requires a meaningful statusMessage. It is only
    // presentation metadata, never an authority grant or child tool argument.
    const auto& explanation = args.at("statusMessage").get_ref<const std::string&>();
    const auto codepoints = std::count_if(explanation.begin(), explanation.end(),
        [](unsigned char byte) { return (byte & 0xc0u) != 0x80u; });
    if (codepoints == 0 || codepoints > 500 ||
        explanation.find('\0') != std::string::npos ||
        explanation.find_first_not_of(" \t\n\r\f\v") == std::string::npos)
    {
        reason = "Execute requires a nonempty statusMessage of at most 500 characters";
        return std::nullopt;
    }
    std::vector<ExecuteItem> result;
    std::unordered_set<std::string> ids;
    const auto& parent_id = provider_call.at("id").get_ref<const std::string&>();
    for (const auto& item : args.at("calls"))
    {
        if (!item.is_object() || item.size() != 3 || !item.contains("id") || !item.at("id").is_string() ||
            !item.contains("tool") || !item.at("tool").is_string() || !item.contains("data") ||
            !item.at("data").is_object())
        {
            reason = "Execute call requires exactly id:string, tool:string, data:object";
            return std::nullopt;
        }
        const auto id = item.at("id").get<std::string>();
        const auto tool = item.at("tool").get<std::string>();
        if (tool == "RequestWorkspaceAccess" && args.at("calls").size() != 1)
        {
            reason = "RequestWorkspaceAccess must be a separate Execute; grants apply to later batches only";
            return std::nullopt;
        }
        if (id.empty() || id.size() > 128 || !ids.insert(id).second || tool.empty() ||
            tool == "ToolCatalog" || tool == "Load" || tool == "Execute")
        {
            reason = "Execute call contains duplicate/invalid id or forbidden manager";
            return std::nullopt;
        }
        bool known = tool == "RequestWorkspaceAccess" || (mcp.is_object() && mcp.contains(tool));
        if (groups.is_object())
            for (auto group = groups.begin(); group != groups.end(); ++group)
            {
                for (const auto& definition : group.value())
                    if (definition.at("function").at("name") == tool)
                        known = true;
            }
        if (!known)
        {
            reason = "Execute target is not in the native catalog or a connected MCP tool: " + tool;
            return std::nullopt;
        }
        const auto native_id = parent_id + "/child/" + std::to_string(result.size());
        result.push_back({id, tool,
                          json{{"id", native_id},
                               {"type", "function"},
                               {"function", {{"name", tool}, {"arguments", item.at("data").dump()}}}}});
    }
    // Host extension operations run during the trusted approval phase.
    // They cannot depend on a native/MCP child still waiting to execute.
    if (execute_mixes_extensions(provider_call))
    {
        reason = "Trusted external controls (Extension and conversation tools) require an "
                 "external-control-only Execute batch. Call ordinary tools in a separate Execute.";
        return std::nullopt;
    }
    return result;
}

bool execute_has_extensions(const std::vector<ExecuteItem>& calls)
{
    for (const auto& item : calls)
        if (trusted_external_tool(item.tool))
            return true;
    return false;
}
} // namespace sessions_v2::detail
