#include <session_v2>
#include "session_internal.h"
#include <context/context.h>
#include <model_protocol>
#include <error/event_port.h>
#include <exception>
namespace sessions_v2
{
    RequestStage declare_request(Session& session)
    {
        detail::SessionData& data = *session.data_;
        detail::require_state(data, SessionState::request);

        try
        {
            detail::require_not_cancelled(data, "declare_request");
            const std::uint64_t current_estimate =
                model_protocol::context_usage::estimate(data.session_current);
            const std::uint64_t total_usage = detail::checked_add(
                data.usage_checkpoint,
                current_estimate);
            const bool compact = detail::should_compact(
                data.usage_checkpoint,
                current_estimate,
                data.compact_threshold);
            const std::uint64_t token = detail::declare_stage(data);

            return RequestStage(
                data.generation,
                token,
                compact,
                total_usage,
                data.context_limit,
                data.model_id,
                data.selected_provider);
        }
        catch (...)
        {
            detail::fail_session(data, std::current_exception());
            if (data.failure.has_value())
                detail::emit_session_failure(*data.failure);
            throw;
        }
    }

}
