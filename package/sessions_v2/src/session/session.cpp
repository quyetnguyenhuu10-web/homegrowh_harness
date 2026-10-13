#include "session.h"
#include "session_internal.h"
#include "runtime_requirements.h"

#include <context/context.h>
#include <context/tool_result_projection.h>
#include <session/session_state.h>

#include <context_usage>
#include <event_port>
#include <error/error.h>
#include <error/event_port.h>

#include <cstdint>
#include <exception>
#include <limits>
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

        std::uint32_t normalize_timeout_ms(
            int timeout,
            std::string_view name)
        {
            if (timeout == -1)
                return (std::numeric_limits<std::uint32_t>::max)();

            if (timeout <= 0)
            {
                throw std::invalid_argument(
                    std::string(name) + " must be -1 or a positive integer");
            }

            return static_cast<std::uint32_t>(timeout);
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
        data.streaming_turn.reset();
        data.active_stage_token = 0;
        ++data.generation;
        data.state = SessionState::closed;
    }
}

namespace sessions_v2
{
    Session::Session(std::unique_ptr<detail::SessionData>&& data) noexcept
        : data_(std::move(data))
    {
    }

    Session::Session(Session&&) noexcept = default;
    Session& Session::operator=(Session&&) noexcept = default;
    Session::~Session() = default;

    SessionState Session::state() const noexcept
    {
        return data_ == nullptr ? SessionState::closed : data_->state;
    }

    bool Session::finished() const noexcept
    {
        return state() == SessionState::finished;
    }

    bool Session::cancel_requested() const noexcept
    {
        return data_ != nullptr && data_->close_token.stop_requested();
    }

    Session register_session(SessionConfig&& config)
    {
        if (!config.history.is_array())
            throw std::invalid_argument("history must be a message array");
        if (!config.tool_definitions.is_array())
            throw std::invalid_argument("tool_definitions must be an array");
        if (config.model_id.empty())
            throw std::invalid_argument("model_id must not be empty");
        if (config.endpoint.empty())
            throw std::invalid_argument("endpoint must not be empty");
        if (config.context_limit == 0)
            throw std::invalid_argument("context_limit must be positive");
        if (config.credential_signature.empty())
            throw std::invalid_argument("credential_signature must not be empty");
        if (!config.request_options.is_object())
            throw std::invalid_argument("request_options must be an object");
        if (!config.request_protocol.is_object() || config.request_protocol.empty()
            || !config.request_protocol.contains("request")
            || !config.request_protocol.contains("history_rules")
            || !config.request_protocol.contains("usage_rules")
            || !config.request_protocol.contains("tool_result_rules"))
            throw ErrorException(Error{"sessions_v2", "register_session", "validation_error",
                "V2 request_protocol requires request, history_rules, usage_rules and tool_result_rules", {}, {}});

        auto runtime_requirements = detail::load_runtime_requirements(config.runtime_path);
        if (std::find(runtime_requirements.allowed_network_access.begin(),
                runtime_requirements.allowed_network_access.end(), config.network)
            == runtime_requirements.allowed_network_access.end())
            throw ErrorException(Error{"sessions_v2", "register_session", "permission_denied",
                "Selected network policy is not listed in runtimev2.toml",
                {{{"field", "runtime.network_access"},
                    {"value", static_cast<std::uint32_t>(config.network)}}}, {}});
        runtime_requirements.network = config.network;
        std::error_code workspace_code;
        auto workspace_path = std::filesystem::canonical(config.workspace_path, workspace_code);
        if (workspace_code) throw std::filesystem::filesystem_error(
            "canonical(workspace_path)", config.workspace_path, workspace_code);
        for (const auto& definition : config.tool_definitions)
        {
            const auto name = definition.at("function").at("name").get<std::string>();
            if (name == "Terminal") throw ErrorException(Error{"sessions_v2", "register_session",
                "unsupported_tool", "Use separate TerminalRun/Write/Read/Status/Resize/Close tools", {{{"tool", name}}}, {}});
        }

        const std::uint32_t tool_result_timeout_ms = detail::normalize_timeout_ms(
            config.tool_result_timeout_ms,
            "tool_result_timeout_ms");
        const std::uint32_t session_timeout_ms = detail::normalize_timeout_ms(
            config.session_timeout_ms,
            "session_timeout_ms");

        (void)detail::current_messages(config.session_current);

        // DB history retains full tool events; sanitize only the context
        // Session owns before any provider request or usage calculation.
        const auto& tool_result_rules = config.request_protocol.at("tool_result_rules");
        detail::project_tool_messages_for_model(config.history, tool_result_rules);
        detail::project_tool_messages_for_model(config.session_current.at("messages"), tool_result_rules);

        const std::uint64_t fixed_context_estimate = detail::fixed_context_estimate(
            config.tool_definitions, config.context_prompt);
        const std::uint64_t usage_checkpoint = detail::checked_add(
            context_usage::estimate(config.history),
            fixed_context_estimate);

        return Session(std::make_unique<detail::SessionData>(
            std::move(config.history),
            std::move(config.session_current),
            std::move(config.tool_definitions),
            config.provider,
            std::move(config.endpoint),
            std::move(config.model_id),
            std::move(config.request_options),
            std::move(config.request_protocol),
            config.context_limit,
            config.compact_threshold,
            tool_result_timeout_ms,
            session_timeout_ms,
            std::move(config.compaction_prompt),
            std::move(config.context_prompt),
            std::move(workspace_path),
            std::move(runtime_requirements),
            std::move(config.credential_signature),
            std::move(config.terminal_owner_id),
            fixed_context_estimate,
            usage_checkpoint,
            config.close_token));
    }

    bool cancel_session(Session& session) noexcept
    {
        return session.data_ != nullptr && session.data_->cancel_source.request_stop();
    }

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
