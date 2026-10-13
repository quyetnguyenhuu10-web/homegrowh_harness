#include "request.h"
#include "session_internal.h"

#include <context/context.h>

#include <context_usage>

#include <exception>
#include <utility>

namespace sessions_v2
{
    RequestStage::RequestStage(
        std::uint64_t generation,
        std::uint64_t token,
        bool compact,
        std::uint64_t context_usage,
        std::uint64_t context_limit,
        std::string model,
        sessions_v2::TransportProvider selected_provider) noexcept
        : generation_(generation),
          token_(token),
          compact_(compact),
          context_usage_(context_usage),
          context_limit_(context_limit),
          model_(std::move(model)),
          selected_provider_(selected_provider)
    {
    }

    bool RequestStage::compact() const noexcept
    {
        return compact_;
    }

    std::uint64_t RequestStage::context_usage() const noexcept
    {
        return context_usage_;
    }

    std::uint64_t RequestStage::context_limit() const noexcept
    {
        return context_limit_;
    }

    const std::string& RequestStage::model() const noexcept
    {
        return model_;
    }

    sessions_v2::TransportProvider RequestStage::selected_provider() const noexcept
    {
        return selected_provider_;
    }

    RequestStage declare_request(Session& session)
    {
        detail::SessionData& data = *session.data_;
        detail::require_state(data, SessionState::request);

        try
        {
            detail::require_not_cancelled(data, "declare_request");
            const std::uint64_t current_estimate =
                context_usage::estimate(data.session_current);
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
