#include "session_internal.h"
#include "streaming_turn.h"
#include <context/context.h>
#include <context/tool_result_projection.h>
#include <util/history.h>
#include <context_usage>
#include <error/error.h>
#include <error/event_port.h>
#include <event_port>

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
                context_usage::estimate(data.history), data.fixed_context_estimate);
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
                context_usage::estimate(data.history), data.fixed_context_estimate);
        }

        void check_tool_context_compaction(detail::SessionData& data)
        {
            detail::require_not_cancelled(data, "compact_context");
            const auto current_estimate = context_usage::estimate(data.session_current);
            if (detail::should_compact(
                    data.usage_checkpoint,
                    current_estimate,
                    data.compact_threshold))
                compact_current_context(data);
            data.streaming_turn->rebase_usage_checkpoint(data.usage_checkpoint);
        }
    }

    std::uint64_t start_request(Session& session, RequestStage&& stage)
    {
        if (!session.data_) throw std::logic_error("session is closed");
        auto& data = *session.data_;
        detail::require_stage(data, SessionState::request, stage.generation_, stage.token_);
        try
        {
            detail::require_not_cancelled(data, "start_request");
            const auto id = stage.token_;
            data.streaming_turn = std::make_unique<detail::StreamingTurn>(detail::TurnInput{
                data.credential_signature, data.endpoint, data.model_id,
                data.request_options, data.request_protocol, data.selected_provider,
                data.compaction_prompt, data.context_prompt, data.session_current, data.tool_definitions, data.history, stage.compact_},
                id, stage.context_usage_, data.context_limit, data.close_token);
            detail::reset_current_messages(data.session_current);
            data.tool_context_started = false;
            detail::commit_stage(data, SessionState::streaming);
            return id;
        }
        catch (...) { fail(data); throw; }
    }
    StreamingRequestStatus request_status(Session& session)
    {
        auto& data = require_streaming(session.data_.get());
        try { return data.streaming_turn->status(); }
        catch (...) { fail(data); throw; }
    }
    StreamingRequestStatus wait_request(Session& session)
    {
        auto& data = require_streaming(session.data_.get());
        try { return data.streaming_turn->wait(); }
        catch (...) { fail(data); throw; }
    }
    void approve_tool(Session& session, std::uint64_t turn_id, std::uint64_t tool_index)
    {
        auto& data = require_streaming(session.data_.get());
        // Reject an invalid permit without closing the active session or executing a tool.
        auto call = control_check(data, [&] { return data.streaming_turn->reserve(turn_id, tool_index); });
        try
        {
            begin_tool_context(data);
            detail::append_tool_call(data.session_current, nlohmann::json(call));
            check_tool_context_compaction(data);

            detail::require_not_cancelled(data, "approve_tool");
            auto handled = data.tool_handler.execute(call);
            detail::require_not_cancelled(data, "approve_tool");
            // The full tool_result event was emitted before execute() returned.
            // Only the model-context copy and its usage estimate are filtered.
            detail::project_tool_result_for_model(
                handled.result_message, data.request_protocol.at("tool_result_rules"));
            auto context_result = handled.result_message;
            data.streaming_turn->accept(tool_index, std::move(handled));
            detail::append_tool_result(data.session_current, std::move(context_result));
            check_tool_context_compaction(data);
        }
        catch (...) { fail(data); throw; }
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
    }
}
