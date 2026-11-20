#include "approve_tool.mcp.support_public.h"
#include "session_internal.h"
#include <tool/tool_call.h>
#include <tool/mcp_catalog.h>
#include <tool/mcp_exchange.h>
#include <error/error.shared_leaf.h>
#include <event_port>
#include <algorithm>

namespace sessions_v2::detail
{
bool approve_mcp_tool(SessionData& data, const nlohmann::json& call, HandledToolCall& handled,
                      const nlohmann::json* provider_call)
{
    using Json = nlohmann::json;
    const auto name = call.at("function").at("name").get<std::string>();
    const bool manager = name == "ListMcp" || name == "LoadMcp";
    if (!manager && !data.mcp_tools.contains(name))
        return false;
    const auto origin = mcp_event_origin(data.mcp_tools, name);
    const auto finish = [&](Result<Json> result)
    {
        handled = data.tool_handler.group_result(provider_call ? *provider_call : call,
                                                 result.value ? *result.value : Json(nullptr), result.error,
                                                 origin);
        if (result.error && result.error->type != "cancelled")
            checked_port(data.port,
                event_port::Emit{"sessions_v2",
                                 event_port::Level::info,
                                 "mcp_error",
                                 {},
                                 {{"call_id", call.at("id")}, {"origin", origin}, {"error", *result.error}}});
    };
    const auto reject = [&](const std::string& message)
    { finish(Result<Json>::failure(Error{"sessions_v2", name, "validation_error", message, {}, {}})); };
    if (manager && !std::any_of(data.base_tool_definitions.begin(), data.base_tool_definitions.end(),
                                [&](const Json& definition)
                                { return definition.at("function").at("name") == "ToolCatalog"; }))
    {
        reject("MCP manager is not advertised in this Session");
        return true;
    }
    const auto mcp_request = [&](Json packet)
    {
        packet["conversation_id"] = data.mcp_conversation_id;
        return mcp_exchange(data.mcp_endpoint, data.mcp_address, std::move(packet),
                            data.tool_result_timeout_ms, data.close_token, data.mcp_hub_connector);
    };
    if (name == "ListMcp")
    {
        const auto& function = call.at("function");
        const auto args = function.contains("arguments") && function["arguments"].is_string()
                              ? Json::parse(function["arguments"].get<std::string>(), nullptr, false)
                              : Json();
        if (!args.is_object() || !args.empty())
            reject("ListMcp accepts an empty object only");
        else if (data.mcp_endpoint.empty())
            finish(Result<Json>::success({{"servers", Json::array()}}));
        else
            finish(mcp_request({{"method", "list"}}));
        return true;
    }
    if (data.mcp_endpoint.empty())
    {
        reject("No trusted MCP service route is configured");
        return true;
    }
    if (name == "LoadMcp")
    {
        auto selected = selected_mcp_ids(call);
        if (!selected)
        {
            finish(Result<Json>::failure(std::move(*selected.error)));
            return true;
        }
        auto snapshots = Json::array();
        for (const auto& id : *selected.value)
        {
            auto tools = mcp_request({{"method", "tools"}, {"server_id", id}});
            if (!tools)
            {
                finish(std::move(tools));
                return true;
            }
            if (!tools.value->is_object() ||
                tools.value->value("server_id", std::string{}) != id.get<std::string>())
            {
                reject("MCP tool snapshot does not match the explicitly selected server");
                return true;
            }
            snapshots.push_back(std::move(*tools.value));
        }
        auto reserved = data.base_tool_definitions;
        for (const auto& group : data.tool_groups)
            for (const auto& definition : group)
                reserved.push_back(definition);
        auto imported = import_mcp_tools(
            snapshots, data.pending_mcp_tools ? *data.pending_mcp_tools : data.mcp_tools, reserved);
        if (!imported)
        {
            finish(std::move(imported));
            return true;
        }
        const auto definitions = mcp_definitions(*imported.value);
        data.pending_mcp_tools = std::move(*imported.value);
        auto loaded = Json::array();
        for (const auto& definition : definitions)
        {
            const auto alias = definition.at("function").at("name").get<std::string>();
            const auto& server = data.pending_mcp_tools->at(alias).at("server_id");
            if (std::find(selected.value->begin(), selected.value->end(), server) != selected.value->end())
                loaded.push_back(alias);
        }
        Json selected_definitions = Json::array();
        for (const auto& definition : definitions)
            if (std::find(loaded.begin(), loaded.end(), definition.at("function").at("name")) != loaded.end())
                selected_definitions.push_back(definition);
        finish(Result<Json>::success({{"status", "loaded"},
                                      {"servers", *selected.value},
                                      {"tools", std::move(loaded)},
                                      {"definitions", std::move(selected_definitions)}}));
        return true;
    }
    const auto& route = data.mcp_tools.at(name);
    const auto args = Json::parse(call.at("function").at("arguments").get<std::string>(), nullptr, false);
    if (!args.is_object())
    {
        reject("MCP tool arguments must be a JSON object");
        return true;
    }
    finish(mcp_request({{"method", "call"},
                    {"server_id", route.at("server_id")},
                    {"generation", route.at("generation")},
                    {"name", route.at("name")},
                    {"arguments", args}}));
    return true;
}
} // namespace sessions_v2::detail
