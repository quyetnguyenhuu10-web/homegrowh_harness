#include <session_v2>
#include "session_internal.h"
#include <context/context.h>
#include <model_protocol>
#include <error/event_port.h>
#include <exception>
namespace sessions_v2
{
    void set_runtime_context(Session& session, std::string context)
    {
        if (!session.data_) throw std::logic_error("session is closed");
        auto& data = *session.data_;
        detail::require_state(data, SessionState::request);
        detail::require_not_cancelled(data, "set_runtime_context");
        if (data.active_stage_token != 0)
            throw ErrorException(Error{"sessions_v2", "set_runtime_context", "state_error",
                "Runtime snapshot cannot change after declare_request", {}, {}});
        const auto prompt = context.empty() ? data.context_prompt : data.context_prompt + "\n\n" + context;
        const auto fixed = detail::fixed_context_estimate(data.tool_definitions, prompt);
        const auto checkpoint = detail::checked_add(
            model_protocol::context_usage::estimate(data.history), fixed);
        data.runtime_context = std::move(context);
        data.fixed_context_estimate = fixed;
        data.usage_checkpoint = checkpoint;
    }

    nlohmann::json runtime_terminals(Session& session)
    {
        if (!session.data_) throw std::logic_error("session is closed");
        auto& data = *session.data_;
        detail::require_state(data, SessionState::request);
        detail::require_not_cancelled(data, "runtime_terminals");
        return data.tool_handler.terminal_snapshot();
    }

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
