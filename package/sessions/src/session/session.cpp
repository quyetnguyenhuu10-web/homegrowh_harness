#include "session.h"
#include "session_internal.h"

#include <context/context.h>
#include <session/session_state.h>

#include <context_usage>
#include <event_port>
#include <error/error.h>
#include <error/event_port.h>
#include <toml++/toml.hpp>

#include <cstdint>
#include <exception>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <utility>

namespace sessions::detail
{
    namespace
    {
        std::string path_text(const std::filesystem::path& path)
        {
            const std::u8string text = path.u8string();
            return {
                reinterpret_cast<const char*>(text.data()),
                text.size()
            };
        }

        struct RuntimeRequirements
        {
            std::filesystem::path tool_runtime_executable;
            std::filesystem::path node_executable;
            std::filesystem::path edit_file_executable;
            std::filesystem::path tool_host;
            std::filesystem::path tool_runtime_tools;
            sandbox::config permissions;
            bool refresh = false;
        };

        sandbox::config_option load_runtime_permission(
            const toml::table& settings,
            const std::filesystem::path& settings_path,
            const char* field,
            const std::filesystem::path& path)
        {
            auto access = settings["runtime"][field]["access"]
                .value<std::string>();
            if (!access || access->empty())
            {
                throw ErrorException(Error{
                    "sessions",
                    "load_runtime_permissions",
                    "configuration_error",
                    std::string("runtime.") + field + ".access is required",
                    {{{"path", path_text(settings_path)},
                      {"field", std::string("runtime.") + field + ".access"}}},
                    {}});
            }

            if (*access == "read_only")
                return sandbox::read_only(path);
            if (*access == "read_write")
                return sandbox::read_write(path);

            throw ErrorException(Error{
                "sessions",
                "load_runtime_permissions",
                "configuration_error",
                std::string("runtime.") + field
                    + ".access must be read_only or read_write",
                {{{"path", path_text(settings_path)},
                  {"field", std::string("runtime.") + field + ".access"},
                  {"value", *access}}},
                {}});
        }

        struct RuntimeEntry
        {
            std::filesystem::path path;
            sandbox::config_option permission;
        };

        RuntimeEntry load_runtime_entry(
            const toml::table& settings,
            const std::filesystem::path& settings_path,
            const char* field)
        {
            auto configured = settings["runtime"][field]["path"]
                .value<std::string>();
            if (!configured || configured->empty())
            {
                throw ErrorException(Error{
                    "sessions",
                    "load_runtime_requirements",
                    "configuration_error",
                    std::string("runtime.") + field + ".path is required",
                    {{{"path", path_text(settings_path)},
                      {"field", std::string("runtime.") + field + ".path"}}},
                    {}});
            }

            std::filesystem::path runtime_path(*configured);
            if (runtime_path.is_relative())
                runtime_path = settings_path.parent_path() / runtime_path;

            std::error_code code;
            if (!std::filesystem::is_regular_file(runtime_path, code))
            {
                if (code)
                {
                    throw std::filesystem::filesystem_error(
                        "runtime requirement could not be inspected",
                        runtime_path,
                        code);
                }
                throw std::filesystem::filesystem_error(
                    std::string("runtime.") + field + ".path is not a regular file",
                    runtime_path,
                    std::make_error_code(std::errc::no_such_file_or_directory));
            }

            auto canonical = std::filesystem::canonical(runtime_path, code);
            if (code)
            {
                throw std::filesystem::filesystem_error(
                    "runtime requirement could not be canonicalized",
                    runtime_path,
                    code);
            }

            auto permission = load_runtime_permission(
                settings,
                settings_path,
                field,
                canonical);
            return {
                std::move(canonical),
                std::move(permission)
            };
        }

        RuntimeEntry load_runtime_directory_entry(
            const toml::table& settings,
            const std::filesystem::path& settings_path,
            const char* field)
        {
            auto configured = settings["runtime"][field]["path"]
                .value<std::string>();
            if (!configured || configured->empty())
            {
                throw ErrorException(Error{
                    "sessions",
                    "load_runtime_requirements",
                    "configuration_error",
                    std::string("runtime.") + field + ".path is required",
                    {{{"path", path_text(settings_path)},
                      {"field", std::string("runtime.") + field + ".path"}}},
                    {}});
            }

            std::filesystem::path runtime_path(*configured);
            if (runtime_path.is_relative())
                runtime_path = settings_path.parent_path() / runtime_path;

            std::error_code code;
            if (!std::filesystem::is_directory(runtime_path, code))
            {
                if (code)
                {
                    throw std::filesystem::filesystem_error(
                        "runtime requirement directory could not be inspected",
                        runtime_path,
                        code);
                }
                throw std::filesystem::filesystem_error(
                    std::string("runtime.") + field + ".path is not a directory",
                    runtime_path,
                    std::make_error_code(std::errc::not_a_directory));
            }

            auto canonical = std::filesystem::canonical(runtime_path, code);
            if (code)
            {
                throw std::filesystem::filesystem_error(
                    "runtime requirement directory could not be canonicalized",
                    runtime_path,
                    code);
            }

            auto permission = load_runtime_permission(
                settings,
                settings_path,
                field,
                canonical);
            return {
                std::move(canonical),
                std::move(permission)
            };
        }

        RuntimeRequirements load_runtime_requirements(
            const std::filesystem::path& settings_path)
        {
            if (settings_path.empty())
                throw std::invalid_argument("settings_path must not be empty");

            std::error_code code;
            if (!std::filesystem::is_regular_file(settings_path, code))
            {
                if (code)
                {
                    throw std::filesystem::filesystem_error(
                        "settings_path could not be inspected",
                        settings_path,
                        code);
                }
                throw std::filesystem::filesystem_error(
                    "settings_path is not a regular file",
                    settings_path,
                    std::make_error_code(std::errc::no_such_file_or_directory));
            }

            toml::table settings;
            try
            {
                settings = toml::parse_file(path_text(settings_path));
            }
            catch (const toml::parse_error& error)
            {
                throw ErrorException(Error{
                    "sessions",
                    "load_runtime_requirements",
                    "configuration_error",
                    error.what(),
                    {{{"path", path_text(settings_path)}}},
                    {}});
            }

            auto refresh = settings["runtime"]["refresh"]
                .value<bool>();
            if (!refresh)
            {
                throw ErrorException(Error{
                    "sessions",
                    "load_runtime_permissions",
                    "configuration_error",
                    "runtime.refresh is required",
                    {{{"path", path_text(settings_path)},
                      {"field", "runtime.refresh"}}},
                    {}});
            }

            RuntimeRequirements result;
            result.refresh = *refresh;

            const auto add_entry = [&result](
                RuntimeEntry&& entry,
                std::filesystem::path& destination)
            {
                destination = std::move(entry.path);
                auto added = result.permissions.add(entry.permission);
                if (added.error)
                {
                    throw ErrorException(convert_error<Error>(
                        std::move(*added.error)));
                }
            };

            add_entry(
                load_runtime_entry(settings, settings_path, "tool_runtime_executable"),
                result.tool_runtime_executable);
            add_entry(
                load_runtime_entry(settings, settings_path, "node_executable"),
                result.node_executable);
            add_entry(
                load_runtime_entry(settings, settings_path, "edit_file_executable"),
                result.edit_file_executable);
            add_entry(
                load_runtime_entry(settings, settings_path, "tool_host"),
                result.tool_host);
            add_entry(
                load_runtime_directory_entry(
                    settings,
                    settings_path,
                    "tool_runtime_tools"),
                result.tool_runtime_tools);

            auto settings_permission = result.permissions.add(
                load_runtime_permission(
                    settings,
                    settings_path,
                    "settings",
                    settings_path));
            if (settings_permission.error)
            {
                throw ErrorException(convert_error<Error>(
                    std::move(*settings_permission.error)));
            }

            return result;
        }

        const char* state_name(SessionState state) noexcept
        {
            switch (state)
            {
                case SessionState::request: return "request";
                case SessionState::response: return "response";
                case SessionState::tool: return "tool";
                case SessionState::finished: return "finished";
                case SessionState::closed: return "closed";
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

        const std::uint32_t tool_result_timeout_ms = detail::normalize_timeout_ms(
            config.tool_result_timeout_ms,
            "tool_result_timeout_ms");
        const std::uint32_t session_timeout_ms = detail::normalize_timeout_ms(
            config.session_timeout_ms,
            "session_timeout_ms");

        (void)detail::current_messages(config.session_current);

        const std::uint64_t tools_estimate =
            detail::tool_definition_estimate(config.tool_definitions);
        const std::uint64_t usage_checkpoint = detail::checked_add(
            context_usage::estimate(config.history),
            tools_estimate);

        return Session(std::make_unique<detail::SessionData>(
            std::move(config.history),
            std::move(config.session_current),
            std::move(config.tool_definitions),
            config.provider,
            std::move(config.endpoint),
            std::move(config.model_id),
            config.context_limit,
            config.compact_threshold,
            tool_result_timeout_ms,
            session_timeout_ms,
            std::move(config.compaction_prompt),
            std::move(config.workspace_path),
            std::move(runtime_requirements.tool_runtime_executable),
            std::move(settings_path),
            std::move(config.sandbox_config),
            std::move(runtime_requirements.permissions),
            std::move(config.credential_signature),
            tools_estimate,
            usage_checkpoint,
            config.refresh_workspace,
            runtime_requirements.refresh));
    }

    SessionResult close_session(Session&& session)
    {
        if (session.data_ == nullptr)
            throw std::logic_error("session is already closed");

        detail::SessionData& data = *session.data_;
        if (data.state == SessionState::closed)
            throw std::logic_error("session is already closed");

        data.session_timeout.cancel();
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
