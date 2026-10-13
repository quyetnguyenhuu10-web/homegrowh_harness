#include "loop.h"

#include <session>

#include <stdexcept>
#include <utility>

namespace sessions
{
    LoopResult loop(SessionConfig&& config)
    {
        Session session = register_session(std::move(config));

        while (!session.finished())
        {
            if (session.cancel_requested())
                throw ErrorException(Error{"sessions", "loop", "cancelled",
                    "Session cancellation was requested", {}, {}});
            switch (session.state())
            {
                case SessionState::request:
                {
                    RequestStage stage = declare_request(session);
                    start_request(session, std::move(stage));
                    break;
                }

                case SessionState::streaming:
                {
                    const StreamingRequestStatus status = wait_request(session);
                    if (status.next_tool && status.next_tool->at("ready").get<bool>())
                    {
                        approve_tool(session, status.turn_id,
                            status.next_tool->at("tool_index").get<std::uint64_t>());
                    }
                    else if (status.model_finished && status.tools_completed == status.tools_seen)
                    {
                        complete_request(session, status.turn_id);
                    }
                    break;
                }

                case SessionState::finished:
                    break;

                case SessionState::closed:
                    throw std::logic_error("sessions loop closed before completion");
            }
        }

        SessionResult result = close_session(std::move(session));
        return LoopResult{
            std::move(result.history),
            std::move(result.usage)
        };
    }
}
