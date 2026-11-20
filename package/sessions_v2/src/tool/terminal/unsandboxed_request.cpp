#include "unsandboxed_request.h"
#include <string>

namespace sessions_v2::detail
{
namespace
{
bool sandbox_false(const nlohmann::json& args)
{
    // Bad model arguments are rejected by tool_runtime's ordinary
    // schema validation, never elevated by this permission parser.
    if (!args.is_object() || !args.contains("sandbox") || !args.at("sandbox").is_boolean())
        return false;
    return !args.at("sandbox").get<bool>();
}
} // namespace

TerminalUnsandboxedRequest terminal_unsandboxed_request(const nlohmann::json& call)
{
    TerminalUnsandboxedRequest result;
    if (!call.is_object() || !call.contains("function") || !call.at("function").is_object() ||
        !call.at("function").contains("name") || !call.at("function").at("name").is_string())
        return result;
    const auto& function = call.at("function");
    const auto name = function.at("name").get<std::string>();
    if (name != "TerminalRun" && name != "Execute")
        return result;
    const auto args = nlohmann::json::parse(function.value("arguments", std::string{}), nullptr, false);
    if (name == "TerminalRun")
    {
        result.direct = sandbox_false(args);
        result.requested = result.direct;
    }
    else if (args.is_object() && args.contains("calls") && args.at("calls").is_array())
    {
        std::uint64_t index = 0;
        for (const auto& child : args.at("calls"))
        {
            if (child.is_object() && child.value("tool", nlohmann::json()) == "TerminalRun" &&
                child.contains("data") && sandbox_false(child.at("data")))
                result.child_indices.insert(index);
            ++index;
        }
        result.requested = !result.child_indices.empty();
    }
    return result;
}
} // namespace sessions_v2::detail
