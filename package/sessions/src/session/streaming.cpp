#include "session_internal.h"
#include "streaming_turn.h"
#include <context/context.h>
#include <error/error.h>

namespace sessions
{
    namespace
    {
        detail::SessionData& require_streaming(detail::SessionData* data)
        {
            if (data == nullptr) throw std::logic_error("session is closed");
            detail::require_state(*data, SessionState::streaming);
            if (!data->streaming_turn) throw std::logic_error("session has no streaming request");
            return *data;
        }
        void fail(detail::SessionData& data)
        {
            detail::fail_session(data, std::current_exception());
            if (data.failure) detail::emit_session_failure(*data.failure, data.session_id);
        }
        template<class Check>
        auto control_check(detail::SessionData& data, Check&& check)
        {
            try { return check(); }
            catch (const ErrorException& exception)
            {
                const auto& error = exception.error();
                if (error.source != "sessions" || error.operation != "tool_control" || error.type != "validation_error")
                    fail(data);
                throw;
            }
            catch (...) { fail(data); throw; }
        }
    }

    std::uint64_t start_request(Session& session, RequestStage&& stage)
    {
        if (!session.data_) throw std::logic_error("session is closed");
        auto& data = *session.data_;
        detail::require_stage(data, SessionState::request, stage.generation_, stage.token_);
        try
        {
            const auto id = stage.token_;
            data.streaming_turn = std::make_unique<detail::StreamingTurn>(detail::TurnInput{
                data.credential_signature, data.endpoint, data.model_id, data.selected_provider,
                data.compaction_prompt, data.session_current, data.tool_definitions, data.history, stage.compact_, data.session_id},
                id, stage.context_usage_, data.context_limit, data.close_token);
            data.session_current = {{"messages", nlohmann::json::array()}};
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
            data.streaming_turn->accept(tool_index, data.tool_handler.execute(call));
            data.session_current = {{"messages", data.streaming_turn->results()}};
        }
        catch (...) { fail(data); throw; }
    }
    void complete_request(Session& session, std::uint64_t turn_id)
    {
        auto& data = require_streaming(session.data_.get());
        control_check(data, [&] { data.streaming_turn->require_complete(turn_id); });
        try
        {
            data.tool_handler.finish_worker();
            auto calls = data.streaming_turn->canonical_calls();
            const bool has_tools = !calls.empty();
            auto turn = data.streaming_turn->take_result();
            data.history = std::move(turn.request.messages);
            if (has_tools) data.history.push_back({{"role", "assistant"}, {"tool_calls", std::move(calls)}});
            data.last_usage = std::move(turn.request.usage);
            data.usage_checkpoint = detail::exact_context_usage(data.last_usage);
            data.session_current = {{"messages", data.streaming_turn->results()}};
            data.streaming_turn.reset();
            detail::commit_stage(data, has_tools ? SessionState::request : SessionState::finished);
        }
        catch (...) { fail(data); throw; }
    }
}
