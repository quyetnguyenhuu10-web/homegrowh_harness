#include <session_v2>
#include "session_internal.h"
#include <stdexcept>
#include <utility>
namespace sessions_v2
{
    SessionResult close_session(Session&& session)
    {
        if (session.data_ == nullptr)
            throw std::logic_error("session is already closed");

        detail::SessionData& data = *session.data_;

        data.cancel_source.request_stop();
        data.session_timeout.cancel();
        data.tool_handler.cancel_worker();
        data.streaming_turn.reset();
        data.state = SessionState::closed;
        data.active_stage_token = 0;
        ++data.generation;

        SessionResult result{
            std::move(data.history),
            std::move(data.last_usage)
        };
        session.data_.reset();
        return result;
    }
}
