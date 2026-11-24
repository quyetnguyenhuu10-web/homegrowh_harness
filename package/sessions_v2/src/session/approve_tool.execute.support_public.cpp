#include "approve_tool.execute.support_public.h"
#include "session_internal.h"
#include <tool/tool_call.h>
#include "streaming_turn.h"
#include <tool/execute_batch.h>
#include <tool/mcp_catalog.h>
#include <tool/mcp_exchange.h>
#include <context/tool_result_projection.h>
#include <context/tool_result_projection.h>
#include <model_text/contains_image.h>
#include <error/error.shared_leaf.h>
#include <event_port>
#include <algorithm>
#include <filesystem>
#include <future>
#include <optional>
#include <sstream>
#include <string>
#include <vector>
#include <unordered_set>

namespace sessions_v2::detail
{
namespace
{
using json = nlohmann::json;

Error parse_external_error(const json& raw)
{
    Error error{raw.at("source").get<std::string>(), raw.at("operation").get<std::string>(),
                raw.at("type").get<std::string>(),   raw.at("message").get<std::string>(),
                raw.at("data").get<json::array_t>(), {}};
    for (const auto& cause : raw.at("causes"))
        error.causes.push_back(parse_external_error(cause));
    return error;
}
json result_content(const HandledToolCall& handled);
std::string model_child_text(const ExecuteItem& item, const HandledToolCall& handled, const json& rules,
                             ModelResultFormatter format_model_result, ToolResultProjector project_tool_result)
{
    // Every text-only child uses its per-tool modelText projection.
    // Do not mutate the tool's raw result (which belongs to UI/DB).
    const auto raw_content = result_content(handled);
    if (!model_text::contains_image(raw_content))
        return format_model_result(item.tool, raw_content);
    // Multimodal tools keep real input_image content parts.
    auto projected = handled.result_message;
    project_tool_result_for_model(projected, rules, project_tool_result);
    const auto& content = projected.at("content");
    if (content.is_string())
        return content.get<std::string>();
    if (!content.is_array())
        throw std::logic_error("Projected tool result has no textual content");
    std::string text;
    for (const auto& part : content)
    {
        if (!part.is_object() || !part.contains("type") ||
            (part.at("type") != "input_text" && part.at("type") != "text"))
            continue;
        const auto& value = part.at("text");
        if (!value.is_string())
            continue;
        if (!text.empty())
            text += "\n";
        text += value.get<std::string>();
    }
    return text;
}
json result_content(const HandledToolCall& handled)
{
    const auto& content = handled.result_message.at("content");
    if (content.is_string())
    {
        auto parsed = json::parse(content.get_ref<const std::string&>(), nullptr, false);
        if (!parsed.is_discarded())
            return parsed;
    }
    return content;
}
const json* external_result(const json& staged, const ExecuteItem& item)
{
    if (staged.is_null())
        return nullptr;
    const auto& results = staged.at("value").at("results");
    for (const auto& record : results)
        if (record.at("id").get_ref<const std::string&>() == item.id)
            return &record;
    return nullptr;
}
bool independent(const ExecuteItem& item, const SessionData& data)
{
    // Only known read-only tools are safely parallel without any
    // dependency analysis. Writes, Computer, Terminal, MCP and Host
    // operations retain input order even within an Execute batch.
    return !data.mcp_tools.contains(item.tool) &&
           (item.tool == "read" || item.tool == "web" || item.tool == "view_image");
}
HandledToolCall dispatch(SessionData& data, ToolCallHandler& handler, const ExecuteItem& item,
                         const json& staged, std::uint64_t turn_id, std::uint64_t tool_index)
{
    if (trusted_external_tool(item.tool))
    {
        if (const auto* record = external_result(staged, item))
        {
            const auto error = record->at("error").is_null()
                                   ? std::optional<Error>{}
                                   : std::optional<Error>{parse_external_error(record->at("error"))};
            return handler.group_result(item.call, record->at("value"), error);
        }
        if (requires_staged_external_result(item.tool))
            throw std::logic_error("Trusted Extension result is missing a child id");
        // The ordinary remote executor owns the canonical conversation
        // call. No staging, retry or fallback to a fabricated Host result.
        return handler.execute(item.call, turn_id, tool_index);
    }
    if (data.mcp_tools.contains(item.tool))
    {
        const auto& route = data.mcp_tools.at(item.tool);
        auto response = mcp_exchange(
            data.mcp_endpoint, data.mcp_address,
            {{"method", "call"},
             {"conversation_id", data.mcp_conversation_id},
             {"server_id", route.at("server_id")},
             {"generation", route.at("generation")},
             {"name", route.at("name")},
             {"arguments", json::parse(item.call.at("function").at("arguments").get<std::string>())}},
            data.tool_result_timeout_ms, data.close_token, data.mcp_hub_connector);
        return handler.group_result(item.call, response.value ? *response.value : json(nullptr),
                                    response.error);
    }
    return handler.execute(item.call, turn_id, tool_index);
}
void emit_child_snapshot(const SessionData& data, const ExecuteItem& item, const std::string& parent_call_id,
                         std::uint64_t turn_id, std::uint64_t tool_index)
{
    json packet{{"turn_id", turn_id},
                {"tool_index", tool_index},
                {"ready", true},
                {"tool_call", item.call},
                {"batch_parent_call_id", parent_call_id},
                {"batch_child_id", item.id}};
    if (data.mcp_tools.contains(item.tool))
        packet["origin"] = mcp_event_origin(data.mcp_tools, item.tool);
    checked_port(data.port, event_port::Emit{
        "sessions_v2", event_port::Level::info, "tool_batch_snapshot", {}, std::move(packet)});
}
void emit_child_result(const SessionData& data, const ExecuteItem& item, const std::string& parent_call_id,
                       const HandledToolCall& result)
{
    json packet{{"call_id", item.call.at("id")},
                {"result", result.result_message},
                {"batch_parent_call_id", parent_call_id},
                {"batch_child_id", item.id}};
    if (data.mcp_tools.contains(item.tool))
        packet["origin"] = mcp_event_origin(data.mcp_tools, item.tool);
    checked_port(data.port,
        event_port::Emit{"sessions_v2", event_port::Level::info, "tool_batch_result", {}, std::move(packet)});
}
json to_record(const ExecuteItem& item, const HandledToolCall& result, json& images)
{
    // Images remain real input_image parts of the parent provider
    // result. They are not flattened into unreadable base64 text.
    auto content = result_content(result);
    if (content.is_array())
        for (auto& part : content)
            if (part.is_object() && part.value("type", std::string{}) == "input_image")
            {
                images.push_back(part);
                part = {{"type", "input_image"}, {"attached", true}};
            }
    json error = nullptr;
    if (content.is_object() && content.value("status", std::string{}) == "error" && content.contains("error"))
    {
        error = content.at("error");
        content = nullptr;
    }
    else if (content.is_object() && content.contains("results") && content.at("results").is_array())
        for (const auto& entry : content.at("results"))
            if (entry.is_object() && entry.value("ok", true) == false && entry.contains("error") &&
                !entry.at("error").is_null())
            {
                error = entry.at("error");
                break;
            }
    return {{"id", item.id}, {"tool", item.tool}, {"value", std::move(content)}, {"error", std::move(error)}};
}

std::optional<Error> discover_requested_mcp_aliases(SessionData& data, const json& provider_call)
{
    const auto args =
        json::parse(provider_call.at("function").value("arguments", std::string{}), nullptr, false);
    if (!args.is_object() || !args.contains("calls") || !args.at("calls").is_array())
        return std::nullopt;
    bool needs_discovery = false;
    std::vector<std::string> missing_aliases;
    for (const auto& child : args.at("calls"))
        if (child.is_object() && child.contains("tool") && child.at("tool").is_string())
        {
            const auto& name = child.at("tool").get_ref<const std::string&>();
            if (name.starts_with("mcp_") && !data.mcp_tools.contains(name))
            {
                needs_discovery = true;
                missing_aliases.push_back(name);
            }
        }
    if (!needs_discovery || data.mcp_endpoint.empty())
        return std::nullopt;

    const auto mcp_request = [&](json packet)
    {
        packet["conversation_id"] = data.mcp_conversation_id;
        return mcp_exchange(data.mcp_endpoint, data.mcp_address, std::move(packet),
                            data.tool_result_timeout_ms, data.close_token, data.mcp_hub_connector);
    };
    auto available = mcp_request({{"method", "list"}});
    if (!available)
        return std::move(*available.error);
    if (!available.value->is_object() || !available.value->contains("servers") ||
        !available.value->at("servers").is_array())
        return Error{"sessions_v2",
                     "discover_mcp",
                     "protocol_error",
                     "Trusted MCP server list must include servers array",
                     {},
                     {}};
    json snapshots = json::array();
    for (const auto& server : available.value->at("servers"))
    {
        if (!server.is_object() || !server.value("connected", false) || !server.contains("id") ||
            !server.at("id").is_string())
            continue;
        const auto& id = server.at("id").get_ref<const std::string&>();
        if (id.empty())
            continue;
        auto tools = mcp_request({{"method", "tools"}, {"server_id", id}});
        if (!tools)
            return std::move(*tools.error);
        if (!tools.value->is_object() || tools.value->value("server_id", std::string{}) != id)
            return Error{"sessions_v2",
                         "discover_mcp",
                         "protocol_error",
                         "Trusted MCP tool snapshot does not match its server ID",
                         {},
                         {}};
        snapshots.push_back(std::move(*tools.value));
    }
    if (snapshots.empty())
        return std::nullopt;
    auto reserved = data.base_tool_definitions;
    for (const auto& group : data.tool_groups)
        for (const auto& definition : group)
            reserved.push_back(definition);
    auto discovered = import_mcp_tools(
        snapshots, data.pending_mcp_tools ? *data.pending_mcp_tools : data.mcp_tools, reserved);
    if (!discovered)
        return std::move(*discovered.error);
    // Invalid names must not change the Session's trusted route
    // catalog. The caller gets the ordinary unknown-tool error.
    if (std::any_of(missing_aliases.begin(), missing_aliases.end(),
                    [&](const std::string& name) { return !discovered.value->contains(name); }))
        return std::nullopt;
    // Discovery does not grant new capabilities: the MCP service
    // exposes only servers already connected/authorized by the Host.
    // Keep routes for current Execute and future Requests.
    data.mcp_tools = *discovered.value;
    if (data.pending_mcp_tools)
        data.pending_mcp_tools = std::move(*discovered.value);
    return std::nullopt;
}
} // namespace
HandledToolCall execute_batch(SessionData& data, const json& provider_call, std::uint64_t turn_id,
                              std::uint64_t tool_index,
                              ModelResultFormatter format_model_result, ToolResultProjector project_tool_result)
{
    if (auto error = discover_requested_mcp_aliases(data, provider_call))
        return data.tool_handler.group_result(provider_call, nullptr, error);
    std::string reason;
    auto items = resolve_execute(provider_call, data.tool_groups, data.mcp_tools, reason);
    if (!items)
        return data.tool_handler.group_result(
            provider_call, nullptr, Error{"sessions_v2", "execute", "validation_error", reason, {}, {}});

    // Extension operations still require a trusted Host handoff. Conversation
    // tools can execute through the remote route instead; a legacy handoff,
    // when present, is consumed exactly once.
    json staged = nullptr;
    if (execute_has_extensions(*items))
    {
        if (auto external = data.streaming_turn->consume_external_result(tool_index, provider_call))
        {
            staged = std::move(*external);
            if (!staged.at("error").is_null())
                return data.tool_handler.group_result(provider_call, nullptr,
                                                      parse_external_error(staged.at("error")));
            if (!staged.at("value").is_object() || !staged.at("value").contains("results") ||
                !staged.at("value").at("results").is_array())
                throw std::logic_error("Trusted Extension result must contain results array");
            // Validate the complete handoff before any remote child starts.
            // Missing staged extension outcomes cannot authorize execution.
            std::unordered_set<std::string> ids;
            for (const auto& record : staged.at("value").at("results"))
            {
                if (!record.is_object() || !record.contains("id") || !record.at("id").is_string() ||
                    !record.contains("value") || !record.contains("error") ||
                    (record.at("value").is_null() == record.at("error").is_null()) ||
                    !ids.insert(record.at("id").get<std::string>()).second ||
                    std::none_of(items->begin(), items->end(), [&](const ExecuteItem& item)
                        { return item.id == record.at("id").get_ref<const std::string&>(); }))
                    throw std::logic_error("Invalid trusted external child result identity or value");
                if (!record.at("error").is_null())
                    (void)parse_external_error(record.at("error"));
            }
            // A legacy staged conversation batch must be complete. The new
            // mixed external-only handoff may contain only Extension results;
            // in that case every conversation child is remote. A partial
            // legacy conversation handoff must never trigger duplicate sends.
            const bool has_extension = std::any_of(items->begin(), items->end(), [](const ExecuteItem& item)
                { return requires_staged_external_result(item.tool); });
            const bool has_staged_conversation = std::any_of(items->begin(), items->end(), [&](const ExecuteItem& item)
                { return !requires_staged_external_result(item.tool) && external_result(staged, item); });
            for (const auto& item : *items)
                if ((requires_staged_external_result(item.tool) || !has_extension || has_staged_conversation) &&
                    !external_result(staged, item))
                    throw std::logic_error("Trusted external result is missing a child id");
        }
    }

    const auto& parent_id = provider_call.at("id").get_ref<const std::string&>();
    json records = json::array();
    json images = json::array();
    std::string model_text;
    const auto& rules = data.request_protocol.at("tool_result_rules");
    const auto append_model = [&](const ExecuteItem& item, const HandledToolCall& handled)
    {
        if (!model_text.empty())
            model_text += "\n\n";
        model_text += "[" + item.id + "] " + item.tool + "\n";
        model_text += model_child_text(item, handled, rules, format_model_result, project_tool_result);
    };
    constexpr std::size_t parallelism = 4;
    for (std::size_t begin = 0; begin < items->size();)
    {
        if (!independent(items->at(begin), data))
        {
            emit_child_snapshot(data, items->at(begin), parent_id, turn_id, tool_index);
            HandledToolCall handled;
            try
            {
                handled = dispatch(data, data.batch_tool_handler, items->at(begin), staged, turn_id, tool_index);
            }
            catch (...)
            {
                if (data.close_token.stop_requested())
                    throw;
                handled = timeout_tool_result(items->at(begin).call,
                                              exception_error("execute_child", std::current_exception()));
            }
            emit_child_result(data, items->at(begin), parent_id, handled);
            append_model(items->at(begin), handled);
            records.push_back(to_record(items->at(begin), handled, images));
            ++begin;
            continue;
        }
        std::size_t end = begin;
        while (end < items->size() && end - begin < parallelism && independent(items->at(end), data))
            ++end;
        std::vector<std::future<HandledToolCall>> tasks;
        for (std::size_t i = begin; i < end; ++i)
            emit_child_snapshot(data, items->at(i), parent_id, turn_id, tool_index);
        for (std::size_t i = begin; i < end; ++i)
            tasks.push_back(std::async(
                std::launch::async,
                [&data, item = items->at(i), turn_id, tool_index]
                {
                    ToolCallHandler worker(data.port, data.runtime, data.execution_tool_definitions,
                                           data.tool_result_timeout_ms, data.close_token,
                                           data.terminal_owner_id, data.conversation_db_path,
                                           data.conversation_id, data.terminal_delta_endpoint,
                                           data.terminal_delta_address, false, true);
                    auto result = worker.execute(item.call, turn_id, tool_index);
                    worker.finish_worker();
                    return result;
                }));
        for (std::size_t i = begin; i < end; ++i)
        {
            HandledToolCall handled;
            try
            {
                handled = tasks[i - begin].get();
            }
            catch (...)
            {
                if (data.close_token.stop_requested())
                    throw;
                handled = timeout_tool_result(items->at(i).call,
                                              exception_error("execute_child", std::current_exception()));
            }
            emit_child_result(data, items->at(i), parent_id, handled);
            append_model(items->at(i), handled);
            records.push_back(to_record(items->at(i), handled, images));
        }
        begin = end;
    }
    const json envelope{{"results", std::move(records)}, {"modelText", std::move(model_text)}};
    if (images.empty())
        return data.tool_handler.group_result(provider_call, envelope, std::nullopt);
    json parts = json::array({{{"type", "input_text"}, {"text", envelope.dump()}}});
    for (auto& image : images)
        parts.push_back(std::move(image));
    return data.tool_handler.publish(
        {provider_call,
         {{"role", "tool"}, {"tool_call_id", provider_call.at("id")}, {"content", std::move(parts)}}});
}
} // namespace sessions_v2::detail
