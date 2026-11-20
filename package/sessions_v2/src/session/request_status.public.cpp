#include "session_internal.h"
#include "streaming_turn.h"
#include <context/tool_result_projection.h>
#include <error/error.shared_leaf.h>
#include <error/error.shared_leaf.h>
#include <event_port>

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
void fail(detail::SessionData& data)
{
    detail::fail_session(data, std::current_exception());
    if (data.failure)
        detail::emit_session_failure(data.port, *data.failure);
}
} // namespace

StreamingRequestStatus request_status(Session& session)
{
    auto& data = require_streaming(session.data_.get());
    try
    {
        return data.streaming_turn->status();
    }
    catch (...)
    {
        const bool available = data.streaming_turn && data.streaming_turn->retryable_failure() &&
                               !data.close_token.stop_requested() && !data.session_timeout.expired();
        if (data.retry_attempt != 0 && (!available || data.retry_attempt == data.retry_maximum))
            detail::checked_port(data.port,
                event_port::Emit{"sessions_v2",
                                 event_port::Level::warning,
                                 available ? "request_retry_exhausted" : "request_retry_failed",
                                 {},
                                 {{"turn_id", data.streaming_turn->id()},
                                  {"origin_turn_id", data.retry_origin_turn_id},
                                  {"attempt", data.retry_attempt},
                                  {"maximum", data.retry_maximum},
                                  {"loop_id", data.loop_id}}});
        if (available && data.retry_attempt != 0 && data.retry_attempt < data.retry_maximum)
        {
            // This retry has failed, but the next retry has not started yet.
            // Keep the native turn/attempt identity and the complete provider
            // failure in EventPort before the Session coordinator schedules
            // another Request. No new turn is allocated at this boundary.
            detail::checked_port(data.port,
                event_port::Emit{"sessions_v2",
                                 event_port::Level::warning,
                                 "request_retry_attempt_failed",
                                 {},
                                 {{"turn_id", data.streaming_turn->id()},
                                  {"origin_turn_id", data.retry_origin_turn_id},
                                  {"attempt", data.retry_attempt},
                                  {"maximum", data.retry_maximum},
                                  {"loop_id", data.loop_id},
                                  {"error", detail::exception_error("request_status", std::current_exception())}}});
        }
        if (available && (data.retry_attempt == 0 || data.retry_attempt < data.retry_maximum))
        {
            // Explicit typed native control boundary. Keep the original
            // provider failure as a cause, without killing this Session.
            auto original = detail::exception_error("request_status", std::current_exception());
            throw ErrorException(Error{"sessions_v2",
                                       "request_status",
                                       "request_retry_available",
                                       "Provider Request failed before its first response",
                                       {{{"turn_id", data.streaming_turn->id()}}},
                                       {std::move(original)}});
        }
        if (available && data.retry_attempt != 0 && data.retry_attempt == data.retry_maximum)
        {
            // Keep the provider failure as the native Session failure, then
            // return a distinct terminal retry status to the caller. The
            // typed wrapper lets the Session composer report exhaustion
            // without mistaking a post-token failure for a spent retry budget.
            const auto failure = detail::exception_error("request_status", std::current_exception());
            const auto turn_id = data.streaming_turn->id();
            const auto origin_turn_id = data.retry_origin_turn_id;
            const auto attempt = data.retry_attempt;
            const auto maximum = data.retry_maximum;
            fail(data);
            throw ErrorException(Error{"sessions_v2",
                                       "request_status",
                                       "request_retry_exhausted",
                                       "Provider Request failed after the final retry attempt",
                                       {{{"turn_id", turn_id},
                                         {"origin_turn_id", origin_turn_id},
                                         {"attempt", attempt},
                                         {"maximum", maximum}}},
                                       {failure}});
        }
        fail(data);
        throw;
    }
}
} // namespace sessions_v2
