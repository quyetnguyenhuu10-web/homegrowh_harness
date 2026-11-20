#include <session_v2>
#include "session_internal.h"

namespace sessions_v2
{
bool pause_session(Session& session, std::uint64_t control_id)
{
    if (!session.data_)
        throw ErrorException(
            Error{"sessions_v2", "pause_session", "state_error", "Session is closed", {}, {}});
    auto& data = *session.data_;
    std::lock_guard lock(data.control_mutex);
    if (data.state == SessionState::finished || data.close_token.stop_requested())
        throw ErrorException(Error{"sessions_v2",
                                   "pause_session",
                                   "state_error",
                                   "Session is not accepting pause controls",
                                   {},
                                   {}});
    data.session_timeout.suspend();
    try
    {
        return data.request_dispatch.pause(control_id, data.loop_id);
    }
    catch (...)
    {
        data.session_timeout.resume();
        throw;
    }
}

bool resume_session(Session& session, std::uint64_t control_id)
{
    if (!session.data_)
        throw ErrorException(
            Error{"sessions_v2", "resume_session", "state_error", "Session is closed", {}, {}});
    auto& data = *session.data_;
    std::lock_guard lock(data.control_mutex);
    if (data.state == SessionState::finished || data.close_token.stop_requested())
        throw ErrorException(Error{"sessions_v2",
                                   "resume_session",
                                   "state_error",
                                   "Session is not accepting resume controls",
                                   {},
                                   {}});
    const bool changed = data.request_dispatch.resume(control_id);
    if (changed)
        data.session_timeout.resume();
    return changed;
}
} // namespace sessions_v2
