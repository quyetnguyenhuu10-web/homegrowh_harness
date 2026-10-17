#include "session_internal.h"
#include "streaming_turn.h"
#include <context/context.h>
#include <context/tool_result_projection.h>
#include <util/history.h>
#include <model_protocol>
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
#include <event_port>
#include <tool/tool_groups.h>
#include <string_view>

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

        void begin_tool_context(detail::SessionData& data)
        {
            if (data.tool_context_started) return;
            data.history = data.streaming_turn->request_messages();
            data.usage_checkpoint = detail::checked_add(
                model_protocol::context_usage::estimate(data.history), data.fixed_context_estimate);
            detail::reset_current_messages(data.session_current);
            data.tool_context_started = true;
        }

        void compact_current_context(detail::SessionData& data)
        {
            detail::require_not_cancelled(data, "compact_context");
            nlohmann::json compact_input = data.history;
            if (!compact_input.is_array()) compact_input = nlohmann::json::array();
            detail::append_messages(compact_input, data.session_current.at("messages"));

            if (compact_input.empty()) return;
            auto compacted = detail::compact_turn_history(
                data.credential_signature, data.endpoint, data.model_id,
                data.selected_provider, data.compaction_prompt,
                compact_input, data.close_token, data.request_options, data.request_protocol);
            data.history = std::move(compacted.messages);
            detail::reset_current_messages(data.session_current);
            data.usage_checkpoint = detail::checked_add(
                model_protocol::context_usage::estimate(data.history), data.fixed_context_estimate);
        }

        void check_tool_context_compaction(detail::SessionData& data)
        {
            detail::require_not_cancelled(data, "compact_context");
            const auto current_estimate = model_protocol::context_usage::estimate(data.session_current);
            if (detail::should_compact(
                    data.usage_checkpoint,
                    current_estimate,
                    data.compact_threshold))
                compact_current_context(data);
            data.streaming_turn->rebase_usage_checkpoint(data.usage_checkpoint);
        }
    }

    void approve_tool(Session& session, std::uint64_t turn_id, std::uint64_t tool_index)
    {
        auto& data = require_streaming(session.data_.get());
        // Reject an invalid permit without closing the active session or executing a tool.
        auto call = control_check(data, [&]
        {
            return data.streaming_turn->reserve(turn_id, tool_index);
        });
        try
        {
            begin_tool_context(data);
            detail::append_tool_call(data.session_current, nlohmann::json(call));

            // This is an intentionally incomplete assistant tool-call message.
            // Never send it to compaction until the matching tool output is
            // committed below. A low threshold used to trigger a provider
            // request here containing a function call without its result.

            detail::require_not_cancelled(data, "approve_tool");
            detail::HandledToolCall handled;
            const auto& name = call.at("function").at("name").get_ref<const std::string&>();
            if (name == "LoadTool" || name == "UnloadTool")
            {
                auto change = detail::prepare_group_change(call,
                    data.base_tool_definitions, data.tool_groups,
                    data.pending_tool_groups ? *data.pending_tool_groups : data.enabled_tool_groups);
                if (change.error)
                    handled = data.tool_handler.group_result(call, nullptr, change.error);
                else
                {
                    // The provider may issue several tool calls in one response.
                    // Keep the current request's schema and worker unchanged until
                    // complete_request, then publish the final loaded group set.
                    if (change.value->changed)
                        data.pending_tool_groups = std::move(change.value->enabled);
                    handled = data.tool_handler.group_result(call,
                        {{"status", change.value->status}, {"group", change.value->group}}, std::nullopt);
                }
            }
            else handled = data.tool_handler.execute(call);
            detail::require_not_cancelled(data, "approve_tool");
            // The full tool_result event was emitted before execute() returned.
            // Only the model-context copy and its usage estimate are filtered.
            detail::project_tool_result_for_model(
                handled.result_message, data.request_protocol.at("tool_result_rules"));
            auto context_result = handled.result_message;
            data.streaming_turn->accept(tool_index, std::move(handled));
            detail::append_tool_result(data.session_current, std::move(context_result));
            // The tool pair is now complete, so compaction is safe.
            check_tool_context_compaction(data);
        }
        catch (...) { fail(data); throw; }
    }
}
