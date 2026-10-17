#include "tool_groups.h"
#include <algorithm>
#include <set>
#include <utility>

namespace sessions_v2::detail
{
    namespace
    {
        using json = nlohmann::json;
        Result<GroupChange> reject(const std::string& message, json data)
        {
            return Result<GroupChange>::failure(Error{
                "sessions_v2", "change_tool_group", "validation_error", message,
                {std::move(data)}, {}});
        }
        std::string tool_name(const json& definition)
        {
            if (!definition.is_object() || definition.value("type", "") != "function"
                || !definition.contains("function") || !definition.at("function").is_object())
                throw std::invalid_argument("tool group definition must be a function");
            const auto& function = definition.at("function");
            if (!function.contains("name") || !function.at("name").is_string()
                || function.at("name").get_ref<const std::string&>().empty()
                || !function.contains("parameters") || !function.at("parameters").is_object())
                throw std::invalid_argument("tool group definition requires name and parameters");
            return function.at("name").get<std::string>();
        }
    }

    void validate_tool_groups(const json& base, const json& groups)
    {
        if (!base.is_array() || !groups.is_object())
            throw std::invalid_argument("tool definitions must be an array and groups an object");
        std::set<std::string> names;
        const auto check = [&](const json& list)
        {
            if (!list.is_array()) throw std::invalid_argument("tool group must be an array");
            for (const auto& definition : list)
                if (!names.insert(tool_name(definition)).second)
                    throw std::invalid_argument("duplicate tool definition across groups");
        };
        check(base);
        for (auto it = groups.begin(); it != groups.end(); ++it)
        {
            if (it.key().empty()) throw std::invalid_argument("tool group name is empty");
            check(it.value());
        }
    }

    json active_group_definitions(const json& base, const json& groups,
        const std::set<std::string>& enabled)
    {
        json definitions = base;
        for (auto it = groups.begin(); it != groups.end(); ++it)
            if (enabled.contains(it.key()))
                for (const auto& definition : it.value())
                    definitions.push_back(definition);
        return definitions;
    }

    Result<GroupChange> prepare_group_change(
        const json& call, const json& base, const json& groups,
        const std::set<std::string>& enabled)
    {
        if (!call.is_object() || !call.contains("function")
            || !call.at("function").is_object())
            return reject("Missing tool function", {{"field", "function"}});
        const auto& function = call.at("function");
        const auto name = function.value("name", std::string());
        if (name != "LoadTool" && name != "UnloadTool")
            return reject("Unsupported tool-group operation", {{"tool", name}});
        // Manager operations must themselves be advertised to this Session.
        // Never treat an unadvertised provider function name as an authority.
        if (!base.is_array() || !std::any_of(base.begin(), base.end(),
            [&name](const json& item) { return tool_name(item) == name; }))
            return reject("Tool-group manager is not declared in active definitions",
                {{"tool", name}});
        if (!function.contains("arguments") || !function.at("arguments").is_string())
            return reject("Tool group arguments must be JSON", {{"field", "arguments"}});
        const auto arguments = json::parse(function.at("arguments").get<std::string>(), nullptr, false);
        if (!arguments.is_object() || arguments.size() != 1
            || !arguments.contains("group") || !arguments.at("group").is_string())
            return reject("Expected only a group name", {{"field", "group"}});
        const auto group = arguments.at("group").get<std::string>();
        if (!groups.is_object() || !groups.contains(group) || !groups.at(group).is_array())
            return reject("Unknown or unavailable tool group", {{"group", group}});

        GroupChange next;
        next.group = group;
        next.enabled = enabled;
        if (name == "LoadTool")
        {
            next.changed = next.enabled.insert(group).second;
            next.status = next.changed ? "loaded" : "already_loaded";
        }
        else
        {
            next.changed = next.enabled.erase(group) != 0;
            next.status = next.changed ? "unloaded" : "not_loaded";
        }
        next.definitions = active_group_definitions(base, groups, next.enabled);
        return Result<GroupChange>::success(std::move(next));
    }
}
