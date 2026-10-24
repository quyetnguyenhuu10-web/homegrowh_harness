#include "session_internal.h"
#include "streaming_turn.h"
#include <context/context.h>
#include <context/tool_result_projection.h>
#include <util/history.h>
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
#include <event_port>
#include <model_protocol>
#include <tool/tool_groups.h>
#include <tool/mcp_catalog.h>
#include <util/native_response_replay.h>

namespace sessions_v2
{
    namespace
    {
        detail::SessionData& require_streaming(detail::SessionData* data)
        {
            if (data == nullptr) throw std::logic_error("session is closed");
            detail::require_not_cancelled(*data, "streaming_control");
            detail::require_state(*data, SessionState::streaming);
            if (!data->streaming_turn) throw std::logic_error("session has no streaming request");
            return *data;
        }
        void fail(detail::SessionData& data)
        {
            detail::fail_session(data, std::current_exception());
            if (data.failure) detail::emit_session_failure(*data.failure);
        }
        template<class Check>
        auto control_check(detail::SessionData& data, Check&& check)
        {
            try { return check(); }
            catch (const ErrorException& exception)
            {
                const auto& error = exception.error();
                if (error.source != "sessions_v2" || error.operation != "tool_control" || error.type != "validation_error")
                    fail(data);
                throw;
            }
            catch (...) { fail(data); throw; }
        }

    }

    void complete_request(Session& session, std::uint64_t turn_id)
    {
        auto& data = require_streaming(session.data_.get());
        control_check(data, [&] { data.streaming_turn->require_complete(turn_id); });
        try
        {
            detail::require_not_cancelled(data, "complete_request");
            const bool has_tools = !data.streaming_turn->canonical_calls().empty();
            // A Send/Session may contain many provider Requests in its tool
            // loop. Keep the one Account Sandbox tool runtime alive between
            // Requests; finishing it here on every tool result used to spawn
            // a fresh account_sandbox_runner.exe for every model tool call.
            // The terminal registry has its own conversation-owned lifetime.
            // Normal EOF cleanup belongs only to the terminal Request that
            // finishes the Session; cancellation still stops the worker.
            if (!has_tools) data.tool_handler.finish_worker();
            detail::require_not_cancelled(data, "complete_request");
            auto turn = data.streaming_turn->take_result();
            data.last_usage = std::move(turn.request.usage);
            const bool groups_changed = data.pending_tool_groups && *data.pending_tool_groups != data.enabled_tool_groups;
            const bool mcp_changed = data.pending_mcp_tools && *data.pending_mcp_tools != data.mcp_tools;
            if (groups_changed || mcp_changed) {
                const auto& groups = data.pending_tool_groups ? *data.pending_tool_groups : data.enabled_tool_groups;
                auto definitions = detail::active_group_definitions(data.base_tool_definitions, data.tool_groups, groups);
                const auto& mcp = data.pending_mcp_tools ? *data.pending_mcp_tools : data.mcp_tools;
                for (const auto& definition : detail::mcp_definitions(mcp)) definitions.push_back(definition);
                const auto fixed = detail::fixed_context_estimate(definitions, data.runtime_context.empty()
                     ? data.context_prompt : data.context_prompt + "\n\n" + data.runtime_context);
                const auto checkpoint = detail::checked_add(model_protocol::context_usage::estimate(data.history), fixed);
                if (groups_changed) data.tool_handler.finish_worker();
                data.tool_definitions = std::move(definitions);
                data.enabled_tool_groups = groups;
                data.mcp_tools = mcp;
                data.fixed_context_estimate = fixed;
                data.usage_checkpoint = checkpoint;
            }
            data.pending_tool_groups.reset();
            data.pending_mcp_tools.reset();
            if (has_tools && turn.response_output.is_array() && !turn.response_output.empty())
            {
                data.session_current["messages"] = detail::native_response_replay(
                    turn.response_output, data.session_current.at("messages"));
            }
            if (!has_tools)
            {
                data.history = std::move(turn.request.messages);
                data.usage_checkpoint = detail::exact_context_usage(data.last_usage);
                detail::reset_current_messages(data.session_current);
            }
            data.streaming_turn.reset();
            detail::commit_stage(data, has_tools ? SessionState::request : SessionState::finished);
            if (!has_tools)
            {
                detail::checked_port(event_port::Emit{
                    "sessions_v2",
                    event_port::Level::info,
                    "session_finished",
                    {},
                    {{"turn_id", turn_id}}
                });
            }
        }
        catch (...) { fail(data); throw; }
    }}
