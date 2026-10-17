#include "session_internal.h"
#include "streaming_turn.h"
#include <context/context.h>
#include <context/tool_result_projection.h>
#include <util/history.h>
#include <error/error.shared_leaf.h>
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
    }

    StreamingRequestStatus request_status(Session& session)
    {
        auto& data = require_streaming(session.data_.get());
        try { return data.streaming_turn->status(); }
        catch (...) { fail(data); throw; }
    }
}
