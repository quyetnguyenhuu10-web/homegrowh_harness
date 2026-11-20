#include "session_internal.h"
#include <tool/tool_call.h>
#include "streaming_turn.h"
#include "approve_tool.mcp.support_public.h"
#include "approve_tool.execute.support_public.h"
#include <context/tool_result_projection.h>
#include <context/load_result_text.h>
#include <model_text/model_text.h>
#include <util/reset_current_messages.h>
#include <util/append_tool_call.h>
#include <util/append_tool_result.h>
#include <model_protocol>
#include <error/error.shared_leaf.h>
#include <error/error.shared_leaf.h>
#include <event_port>
#include <tool/tool_groups.h>
#include <tool/execute_extensions.shared_leaf.h>
#include <tool/terminal/unsandboxed_request.h>
#include <algorithm>
#include <string_view>
#include <filesystem>
#include <future>
#include <vector>

namespace sessions_v2
{
namespace
{
detail::SessionData& require_streaming(detail::SessionData* data)
{
    if (data == nullptr)
        throw std::logic_error("session is closed");
    detail::require_not_cancelled(*data, "streaming_control");
    detail::require_state(*data, SessionState::streaming);
    if (!data->streaming_turn)
        throw std::logic_error("session has no streaming request");
    return *data;
}
Error external_error(const nlohmann::json& raw)
{
    Error error{raw.at("source").get<std::string>(),
                raw.at("operation").get<std::string>(),
                raw.at("type").get<std::string>(),
                raw.at("message").get<std::string>(),
                raw.at("data").get<nlohmann::json::array_t>(),
                {}};
    for (const auto& cause : raw.at("causes"))
        error.causes.push_back(external_error(cause));
    return error;
}
void fail(detail::SessionData& data)
{
    detail::fail_session(data, std::current_exception());
    if (data.failure)
        detail::emit_session_failure(data.port, *data.failure);
}
template <class Check> auto control_check(detail::SessionData& data, Check&& check)
{
    try
    {
        return check();
    }
    catch (const ErrorException& exception)
    {
        const auto& error = exception.error();
        if (error.source != "sessions_v2" || error.operation != "tool_control" ||
            error.type != "validation_error")
            fail(data);
        throw;
    }
    catch (...)
    {
        fail(data);
        throw;
    }
}

void begin_tool_context(detail::SessionData& data)
{
    if (data.tool_context_started)
        return;
    data.history = data.streaming_turn->request_messages();
    // The provider's exact response usage replaces the previous
    // request estimate at complete_request. Never re-estimate the
    // whole history here: it can be much larger than actual tokens.
    detail::reset_current_messages(data.session_current);
    data.tool_context_started = true;
}

} // namespace

void approve_tool(Session& session, std::uint64_t turn_id, std::uint64_t tool_index)
{
    auto& data = require_streaming(session.data_.get());
    // Reject an invalid permit without closing the active session or executing a tool.
    auto call = control_check(data, [&] { return data.streaming_turn->reserve(turn_id, tool_index); });
    try
    {
        // Only the trusted Host's prior one-call grant can authorize a
        // sandbox:false request. A missing grant yields an ordinary paired
        // tool result; no terminal child is launched.
        const auto unrestricted = detail::terminal_unsandboxed_request(call);
        const auto grant_key = std::make_pair(turn_id, tool_index);
        const auto grant = data.terminal_unsandboxed_grants.find(grant_key);
        const bool identity_matches =
            grant != data.terminal_unsandboxed_grants.end() && grant->second.canonical_call == call;
        const bool trusted_unsandboxed =
            unrestricted.direct && identity_matches && grant->second.child_indices.empty();
        std::set<std::uint64_t> permitted_children;
        if (!unrestricted.direct && identity_matches)
            permitted_children = grant->second.child_indices;
        if (grant != data.terminal_unsandboxed_grants.end())
            data.terminal_unsandboxed_grants.erase(grant);
        begin_tool_context(data);
        detail::append_tool_call(data.session_current, nlohmann::json(call));

        // This is an intentionally incomplete assistant tool-call message.
        // Never send it to compaction until the matching tool output is
        // committed below. A low threshold used to trigger a provider
        // request here containing a function call without its result.

        detail::require_not_cancelled(data, "approve_tool");
        detail::HandledToolCall handled;
        const auto& name = call.at("function").at("name").get_ref<const std::string&>();
        if (unrestricted.direct && !trusted_unsandboxed)
            handled = data.tool_handler.group_result(
                call, nullptr,
                Error{"sessions_v2",
                      "terminal_unsandboxed",
                      "permission_denied",
                      "TerminalRun sandbox:false requires explicit trusted user approval",
                      {{{"turn_id", turn_id}, {"tool_index", tool_index}}},
                      {}});
        else if (!detail::advertised_tool(data.tool_definitions, name))
            handled = data.tool_handler.group_result(
                call, nullptr,
                Error{"sessions_v2",
                      "tool_dispatch",
                      "validation_error",
                      "Unadvertised tool name; provider exposes ToolCatalog and Execute only",
                      {},
                      {}});
        else if (detail::trusted_external_tool(name))
        {
            // Only the trusted Host may submit this exact result, before
            // approval. It is consumed once, then emitted with the provider's
            // real tool_call_id and normal group_result envelope/events.
            auto external = data.streaming_turn->consume_external_result(tool_index, call);
            std::optional<Error> error;
            if (!external.at("error").is_null())
                error = external_error(external.at("error"));
            handled = data.tool_handler.group_result(call, external.at("value"), error);
        }
        else if (name == "RequestWorkspaceAccess")
        {
            // Grant is made only by the separate trusted Session API
            // *before* approve_tool. Model arguments never grant access.
            auto args =
                nlohmann::json::parse(call.at("function").value("arguments", std::string()), nullptr, false);
            std::string path;
            bool approved = false;
            if (args.is_object() && args.contains("path") && args.at("path").is_string() &&
                args.at("path").get_ref<const std::string&>().find('\0') == std::string::npos)
            {
                path = args.at("path").get<std::string>();
                std::error_code ec;
                const auto requested = std::filesystem::canonical(std::filesystem::u8path(path), ec);
                if (!ec && std::filesystem::is_directory(requested))
                {
                    for (const auto& granted : data.runtime.write_paths)
                    {
                        std::error_code equivalent_error;
                        if (std::filesystem::equivalent(requested, granted, equivalent_error) &&
                            !equivalent_error)
                        {
                            approved = true;
                            break;
                        }
                    }
                    if (!approved)
                        for (const auto& granted : data.approved_workspace_write_paths)
                        {
                            std::error_code equivalent_error;
                            if (std::filesystem::equivalent(requested, granted, equivalent_error) &&
                                !equivalent_error)
                            {
                                approved = true;
                                break;
                            }
                        }
                }
            }
            handled = data.tool_handler.group_result(call,
                                                     {{"status", approved ? "approved" : "denied"},
                                                      {"access", approved ? "read_write" : "none"},
                                                      {"path", path},
                                                      {"applies_to", approved ? "following_tools" : "none"}},
                                                     std::nullopt);
        }
        else if (name == "Execute")
            handled = detail::execute_batch(data, call, turn_id, tool_index, permitted_children,
                                            &model_text::for_tool, &model_protocol::tool_results::project);
        else if (name == "ToolCatalog")
        {
            const auto args =
                nlohmann::json::parse(call.at("function").value("arguments", std::string()), nullptr, false);
            const auto action = args.is_object() && args.contains("action") && args.at("action").is_string()
                                    ? args.at("action").get<std::string>()
                                    : std::string();
            if (action == "list_native" && args.size() == 1)
            {
                auto groups = nlohmann::json::array();
                for (auto it = data.tool_groups.begin(); it != data.tool_groups.end(); ++it)
                    groups.push_back({{"group", it.key()}, {"available", true}, {"definitions", it.value()}});
                handled = data.tool_handler.group_result(call, {{"groups", std::move(groups)}}, std::nullopt);
            }
            else if (action == "native" && args.size() == 2 && args.contains("group") &&
                     args.at("group").is_string())
            {
                const auto group = args.at("group").get<std::string>();
                if (!data.tool_groups.contains(group))
                    handled = data.tool_handler.group_result(call, nullptr,
                                                             Error{"sessions_v2",
                                                                   "ToolCatalog",
                                                                   "validation_error",
                                                                   "Unknown or unavailable native tool group",
                                                                   {{{"group", group}}},
                                                                   {}});
                else
                    handled = data.tool_handler.group_result(call,
                                                             {{"status", "available"},
                                                              {"group", group},
                                                              {"definitions", data.tool_groups.at(group)}},
                                                             std::nullopt);
            }
            else if (action == "list_mcp" && args.size() == 1)
            {
                auto inner = call;
                inner["function"]["name"] = "ListMcp";
                inner["function"]["arguments"] = "{}";
                (void)detail::approve_mcp_tool(data, inner, handled, &call);
            }
            else if (action == "mcp" && args.size() == 2 && args.contains("servers") &&
                     args.at("servers").is_array())
            {
                auto inner = call;
                inner["function"]["name"] = "LoadMcp";
                inner["function"]["arguments"] = nlohmann::json{{"servers", args.at("servers")}}.dump();
                (void)detail::approve_mcp_tool(data, inner, handled, &call);
            }
            else
                handled = data.tool_handler.group_result(
                    call, nullptr,
                    Error{"sessions_v2",
                          "ToolCatalog",
                          "validation_error",
                          "ToolCatalog requires action=list_native|list_mcp|native|mcp with its exact fields",
                          {},
                          {}});
        }
        else if (detail::approve_mcp_tool(data, call, handled))
        {
        }
        else if (name == "LoadTool")
        {
            auto change = detail::prepare_group_change(call, data.base_tool_definitions, data.tool_groups,
                                                       data.pending_tool_groups ? *data.pending_tool_groups
                                                                                : data.enabled_tool_groups);
            if (change.error)
                handled = data.tool_handler.group_result(call, nullptr, change.error);
            else
            {
                // The new group is available at the next Request boundary,
                // but its ORIGINAL full schema is returned immediately.
                if (change.value->changed)
                    data.pending_tool_groups = std::move(change.value->enabled);
                handled = data.tool_handler.group_result(
                    call,
                    {{"status", change.value->status},
                     {"group", change.value->group},
                     {"definitions", data.tool_groups.at(change.value->group)}},
                    std::nullopt);
            }
        }
        else
            handled = data.tool_handler.execute(call, trusted_unsandboxed);
        detail::require_not_cancelled(data, "approve_tool");
        // The full tool_result event was emitted before execute() returned.
        // Only the model-context copy and its usage estimate are filtered.
        // Extension Host results are arrays/objects with no standard
        // modelText field. Project their *copy* using the exact approved
        // tool name, never rewriting the raw Host event for UI or DB.
        model_text::project_named(name, handled.result_message);
        detail::project_load_result_for_model(name, handled.result_message);
        detail::project_tool_result_for_model(handled.result_message,
                                              data.request_protocol.at("tool_result_rules"),
                                              &model_protocol::tool_results::project);
        auto context_result = handled.result_message;
        data.streaming_turn->accept(tool_index, std::move(handled));
        detail::append_tool_result(data.session_current, std::move(context_result));
        // Complete Request owns compaction after ALL tool results are present.
        // The model can still stream additional calls after this result.
    }
    catch (...)
    {
        fail(data);
        throw;
    }
}

void approve_tools(Session& session, std::uint64_t turn_id, const std::vector<std::uint64_t>& tool_indices)
{
    auto& data = require_streaming(session.data_.get());
    // The provider's canonical list, not a caller-supplied tool payload,
    // defines the batch. Validate every index before executing any tool.
    const auto calls =
        control_check(data, [&] { return data.streaming_turn->batch_calls(turn_id, tool_indices); });
    const auto independent = [&](const nlohmann::json& call)
    {
        const auto& name = call.at("function").at("name").get_ref<const std::string&>();
        if (!detail::advertised_tool(data.tool_definitions, name))
            return false;
        return name != "ToolCatalog" && name != "Execute" && name != "LoadTool" && name != "ListMcp" &&
               name != "LoadMcp" && name != "RequestWorkspaceAccess" &&
               !detail::trusted_external_tool(name) && name.rfind("Computer", 0) != 0 &&
               name.rfind("Terminal", 0) != 0 && !data.mcp_tools.contains(name);
    };
    // Stateful manager/permission/MCP/Computer/Terminal tools retain their
    // sequential ordering. Never execute them against isolated workers.
    if (!std::all_of(calls.begin(), calls.end(),
                     [&](const auto& entry) { return independent(entry.second); }))
    {
        for (const auto index : tool_indices)
            approve_tool(session, turn_id, index);
        return;
    }
    try
    {
        detail::require_not_cancelled(data, "approve_tools");
        data.streaming_turn->reserve_batch(turn_id, tool_indices);
        begin_tool_context(data);
        for (const auto& [index, call] : calls)
        {
            (void)index;
            detail::append_tool_call(data.session_current, nlohmann::json(call));
        }
        // Each concurrent worker owns its own sandbox process and isolated
        // terminal broker; only the Session handler publishes paired events
        // and accounts for results. Session history, credentials and runtime
        // grants remain Session-owned/read-only.
        // Bound fan-out to avoid one process per unbounded provider call.
        constexpr std::size_t parallelism = 4;
        for (std::size_t offset = 0; offset < calls.size(); offset += parallelism)
        {
            const auto end = std::min(calls.size(), offset + parallelism);
            std::vector<std::future<detail::HandledToolCall>> pending;
            pending.reserve(end - offset);
            for (std::size_t pos = offset; pos < end; ++pos)
            {
                const auto call = calls[pos].second;
                pending.push_back(
                    std::async(std::launch::async,
                               [&data, call]
                               {
                                   detail::ToolCallHandler worker(
                                       data.port, data.workspace_path, data.runtime, data.execution_tool_definitions,
                                       data.tool_result_timeout_ms, data.close_token, data.terminal_owner_id,
                                       data.conversation_db_path, data.conversation_id,
                                       data.terminal_delta_endpoint, data.terminal_delta_address, false);
                                   auto result = worker.execute(call);
                                   worker.finish_worker();
                                   return result;
                               }));
            }
            // Commit in provider tool-index order, irrespective of completion
            // order. Never start another provider Request from this loop.
            for (std::size_t pos = offset; pos < end; ++pos)
            {
                auto handled = pending[pos - offset].get();
                detail::require_not_cancelled(data, "approve_tools");
                handled = data.tool_handler.publish(std::move(handled));
                const auto& name = calls[pos].second.at("function").at("name").get_ref<const std::string&>();
                model_text::project_named(name, handled.result_message);
                detail::project_tool_result_for_model(handled.result_message,
                                                      data.request_protocol.at("tool_result_rules"),
                                                      &model_protocol::tool_results::project);
                auto context_result = handled.result_message;
                data.streaming_turn->accept(calls[pos].first, std::move(handled));
                detail::append_tool_result(data.session_current, std::move(context_result));
            }
        }
    }
    catch (...)
    {
        fail(data);
        throw;
    }
}
} // namespace sessions_v2
