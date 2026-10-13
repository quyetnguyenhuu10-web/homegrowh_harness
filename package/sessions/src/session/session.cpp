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

namespace sessions::detail
{
    namespace
    {
        [[noreturn]] void sandbox_failure(sandbox::Error error)
        {
            throw ErrorException(convert_error<Error>(std::move(error)));
        }

        const char* filesystem_access_name(
            sandbox::filesystem_access access) noexcept
        {
            switch (access)
            {
                case sandbox::filesystem_access::none: return "none";
                case sandbox::filesystem_access::read_only: return "read_only";
                case sandbox::filesystem_access::read_write: return "read_write";
            }
            return "unknown";
        }

        const char* registry_mode_name(
            sandbox::registry_mode mode) noexcept
        {
            switch (mode)
            {
                case sandbox::registry_mode::refresh: return "refresh";
                case sandbox::registry_mode::reconcile: return "reconcile";
            }
            return "unknown";
        }

        void emit_workspace_access_ready(
            const std::filesystem::path& workspace_path,
            sandbox::filesystem_access access,
            bool apply,
            sandbox::registry_mode mode)
        {
            checked_port(event_port::Emit{
                "sessions",
                event_port::Level::info,
                "workspace_access_ready",
                {},
                {
                    {"workspace_path", workspace_path.string()},
                    {"filesystem_access", filesystem_access_name(access)},
                    {"apply", apply},
                    {"registry_mode", registry_mode_name(mode)}
                }
            });
        }

        void emit_sandbox_path_errors(
            std::vector<sandbox::access_path_error>&& errors)
        {
            for (auto& path_error : errors)
            {
                checked_port(event_port::Emit{
                    "sandbox",
                    event_port::Level::error,
                    "path_error",
                    {},
                    {
                        {"path", path_error.path.string()},
                        {"error", convert_error<Error>(std::move(path_error.error))}
                    }
                });
            }
        }

        sandbox::config prepare_runtime_permissions(
            RuntimeRequirements& requirements,
            bool apply,
            bool traverse_ancestors)
        {
            sandbox::config config;
            for (const RuntimePermission& permission : requirements.permissions)
            {
                auto prepared = sandbox::apply_access(
                    permission.path,
                    permission.access,
                    apply,
                    requirements.registry_mode,
                    traverse_ancestors);
                if (prepared.error)
                    sandbox_failure(std::move(*prepared.error));

                emit_sandbox_path_errors(std::move(prepared.value->path_errors));

                auto merged = config.merge(std::move(prepared.value->filesystem));
                if (merged.error)
                    sandbox_failure(std::move(*merged.error));
            }
            return config;
        }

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
                std::string("sessions stage mismatch: expected ") +
                state_name(expected) +
                ", current " +
                state_name(data.state));
        }
    }

    void require_not_cancelled(const SessionData& data, const char* operation)
    {
        if (data.close_token.stop_requested())
            throw ErrorException(Error{"sessions", operation, "cancelled",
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
            throw std::logic_error("sessions stage is stale");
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

        data.session_timeout.cancel();
        data.tool_handler.cancel_worker();
        data.streaming_turn.reset();
        data.active_stage_token = 0;
        ++data.generation;
        data.state = SessionState::closed;
    }
}

namespace sessions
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
            throw ErrorException(Error{"sessions", "register_session", "validation_error",
                "V2 request_protocol requires request, history_rules, usage_rules and tool_result_rules", {}, {}});

        std::error_code settings_code;
        std::filesystem::path settings_path =
            std::filesystem::canonical(config.settings_path, settings_code);
        if (settings_code)
        {
            throw std::filesystem::filesystem_error(
                "settings_path could not be canonicalized",
                config.settings_path,
                settings_code);
        }
        detail::RuntimeRequirements runtime_requirements =
            detail::load_runtime_requirements(settings_path);

        auto workspace_access = sandbox::apply_access(
            config.workspace_path,
            config.filesystem_access,
            config.apply,
            config.workspace_registry_mode,
            config.traverse_ancestors);
        if (workspace_access.error)
            detail::sandbox_failure(std::move(*workspace_access.error));

        detail::emit_sandbox_path_errors(std::move(workspace_access.value->path_errors));

        sandbox::config runtime_config =
            detail::prepare_runtime_permissions(
                runtime_requirements, config.apply, config.traverse_ancestors);

        detail::emit_workspace_access_ready(
            config.workspace_path,
            config.filesystem_access,
            config.apply,
            config.workspace_registry_mode);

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
            std::move(config.workspace_path),
            std::move(runtime_requirements.tool_runtime_executable),
            std::move(settings_path),
            std::move(workspace_access.value->filesystem),
            std::move(runtime_config),
            config.network_access,
            std::move(config.credential_signature),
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
