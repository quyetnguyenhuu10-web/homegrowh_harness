#include "session.h"
#include "session_internal.h"



#include <cstdint>
#include <exception>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace sessions_v2::detail
{
    namespace
    {
        const char* state_name(SessionState state) noexcept
        {
            switch (state)
            {
                case SessionState::request: return "request";
                case SessionState::finished: return "finished";
                case SessionState::closed: return "closed";
                case SessionState::streaming: return "streaming";
            }
            return "unknown";
        }

    }

    void require_state(SessionData& data, SessionState expected)
    {
        if (data.state != expected)
        {
            throw std::logic_error(
                std::string("sessions_v2 stage mismatch: expected ") +
                state_name(expected) +
                ", current " +
                state_name(data.state));
        }
    }

    void require_not_cancelled(const SessionData& data, const char* operation)
    {
        if (data.session_timeout.expired())
            throw ErrorException(Error{"sessions_v2", operation, "timeout", "Session exceeded its timeout",
                {{{"timeout_ms", data.session_timeout_ms}}}, {}});
        if (data.close_token.stop_requested())
            throw ErrorException(Error{"sessions_v2", operation, "cancelled",
                "Session cancellation was requested", {}, {}});
    }

    std::uint64_t declare_stage(SessionData& data)
    {
        const std::uint64_t token = data.next_stage_token++;
        data.active_stage_token = token;
        return token;
    }

    void require_stage(
        SessionData& data,
        SessionState expected,
        std::uint64_t generation,
        std::uint64_t token)
    {
        require_state(data, expected);
        if (generation != data.generation || token != data.active_stage_token)
            throw std::logic_error("sessions_v2 stage is stale");
    }

    void commit_stage(SessionData& data, SessionState next_state) noexcept
    {
        data.active_stage_token = 0;
        ++data.generation;
        data.state = next_state;
    }

    void fail_session(
        SessionData& data,
        std::exception_ptr exception) noexcept
    {
        if (data.state == SessionState::closed)
            return;

        data.failure = SessionFailure{
            std::move(exception),
            data.state
        };

        data.cancel_source.request_stop();
        data.session_timeout.cancel();
        data.tool_handler.cancel_worker();
        if (data.streaming_turn)
        {
            // A failed streaming command can destroy StreamingTurn before a
            // later queued cancel is executed. Retain provider-assigned IDs
            // so only an explicit cancellation can reconcile missing results
            // through ToolCallHandler, never by inventing provider history.
            data.streaming_turn->cancel();
            try { data.pending_tools_on_cancel = data.streaming_turn->unresolved_calls(); }
            catch (...) { data.pending_tool_capture_failure = std::current_exception(); }
        }
        data.streaming_turn.reset();
        data.active_stage_token = 0;
        ++data.generation;
        data.state = SessionState::closed;
    }
}
