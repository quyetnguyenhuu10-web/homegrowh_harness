#include "session_internal.h"
#include "streaming_turn.h"
#include <error/error.shared_leaf.h>
#include <stdexcept>

namespace sessions_v2
{
    void submit_external_tool_result(Session& session, std::uint64_t turn_id,
        std::uint64_t tool_index, const std::string& tool_call_id,
        const std::string& tool_name, nlohmann::json result)
    {
        if (!session.data_) throw std::logic_error("session is closed");
        auto& data = *session.data_;
        detail::require_not_cancelled(data, "submit_external_tool_result");
        detail::require_state(data, SessionState::streaming);
        if (!data.streaming_turn) throw std::logic_error("session has no streaming request");
        try
        {
            data.streaming_turn->stage_external_result(
                turn_id, tool_index, tool_call_id, tool_name, std::move(result));
        }
        catch (const ErrorException& exception)
        {
            // Wrong identity, name, order or replay is a rejected control
            // command. It must not kill the active provider request.
            const auto& error = exception.error();
            if (error.source != "sessions_v2" || error.operation != "tool_control"
                || error.type != "validation_error")
            {
                detail::fail_session(data, std::current_exception());
                if (data.failure) detail::emit_session_failure(data.port, *data.failure);
            }
            throw;
        }
        catch (...)
        {
            detail::fail_session(data, std::current_exception());
            if (data.failure) detail::emit_session_failure(data.port, *data.failure);
            throw;
        }
    }
}
