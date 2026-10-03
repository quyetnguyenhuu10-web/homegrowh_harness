#include "runtime.h"
#include "wire_json.h"
#include <session/registration.h>
#include <error/error.h>
#include <error/event_port.h>

namespace sessions_runtime
{
    namespace
    {
        bool same_workspace(const std::filesystem::path& lhs, const std::filesystem::path& rhs)
        {
#if defined(_WIN32)
            return _wcsicmp(lhs.lexically_normal().c_str(), rhs.lexically_normal().c_str()) == 0;
#else
            return lhs.lexically_normal() == rhs.lexically_normal();
#endif
        }

        bool requests_filesystem(const sandbox::config& config, const sessions::WorkspaceConfig& workspace,
            const sandbox::registry_result& result)
        {
            if (config.requests(workspace.path, workspace.filesystem_access)) return true;
            if (!result.registered) return false;
            const auto& registered = *result.registered;
            return config.requests(registered.path, registered.access)
                || config.requests(registered.requested_path, registered.access);
        }

        bool requests_network(const sessions::SessionConfig& session, const sessions::WorkspaceConfig& workspace)
        {
            return workspace.network_access == sandbox::network_access::internet_client
                && same_workspace(session.workspace_path, workspace.path)
                && session.sandbox_config.requests(workspace.network_access);
        }

        void emit_workspace_failure(const sessions::WorkspaceConfig& workspace, std::exception_ptr failure)
        {
            const auto path = workspace.path.u8string();
            sessions::detail::checked_port(event_port::Emit{"session_runtime", event_port::Level::error,
                "workspace_registration_failed", {}, {{"path", std::string(path.begin(), path.end())},
                    {"filesystem_access", workspace.filesystem_access == sandbox::permission::read_only
                        ? "read_only" : "read_write"}, {"error", error_json(failure, "register_workspace")}}});
        }
    }

    void Runtime::publish_session(std::size_t index, sessions::SessionConfig&& config,
        std::exception_ptr failure) noexcept
    {
        std::filesystem::path workspace;
        std::optional<sessions::Session> created;
        try
        {
            workspace = config.workspace_path;
            if (failure) std::rethrow_exception(failure);
            if (close_source_.stop_requested()) return;
            sessions::register_runtime_permissions(config);
            created.emplace(sessions::register_session(std::move(config)));
        }
        catch (...) { failure = std::current_exception(); }
        {
            std::lock_guard lock(registration_mutex_);
            auto& entry = *sessions_[index];
            entry.session = std::move(created);
            entry.failure = failure;
            entry.ready = true;
        }
        registration_ready_.notify_all();
        try
        {
            auto references = sessions::detail::session_references(std::optional<std::uint64_t>(index));
            nlohmann::json data{{"session_id", index}};
            if (failure) data["error"] = error_json(failure, "register_session");
            else
            {
                data["state"] = "request";
                const auto text = workspace.u8string();
                data["workspace_path"] = std::string(text.begin(), text.end());
            }
            sessions::detail::checked_port(event_port::Emit{"session_runtime",
                failure ? event_port::Level::error : event_port::Level::info,
                failure ? "session_registration_failed" : "session_ready",
                std::move(references), std::move(data)});
        }
        catch (...) { emit_runtime_failure("registration_event", std::current_exception(), 1); }
    }

    void Runtime::register_workspaces(sessions::SessionRuntimeConfig&& config) noexcept
    {
        std::vector<bool> published;
        std::vector<bool> network_ready;
        try
        {
            published.resize(config.sessions.size(), false);
            network_ready.resize(config.sessions.size(), false);
            // network=none requests no network capability and is ready immediately.
            for (std::size_t index = 0; index < config.sessions.size(); ++index)
            {
                network_ready[index] = config.sessions[index].sandbox_config.requests(
                    sandbox::network_access::none);
                if (network_ready[index] && config.sessions[index].sandbox_config.filesystem_bound())
                {
                    publish_session(index, std::move(config.sessions[index]));
                    published[index] = true;
                }
            }
            // Session owns this batch. Each sandbox call registers one root.
            for (const auto& workspace : config.workspaces)
            {
                if (close_source_.stop_requested()) break;
                auto current = register_workspace_(workspace);
                std::exception_ptr failure;
                try { sessions::detail::require_registration(current); }
                catch (...) { failure = std::current_exception(); }
                bool matched = false;
                for (std::size_t index = 0; index < config.sessions.size(); ++index)
                {
                    if (published[index]) continue;

                    const bool filesystem_requested = requests_filesystem(
                        config.sessions[index].sandbox_config, workspace, current);
                    const bool network_requested = requests_network(config.sessions[index], workspace);

                    if (filesystem_requested || network_requested)
                        matched = true;

                    if (failure && (filesystem_requested || network_requested))
                    {
                        publish_session(index, std::move(config.sessions[index]), failure);
                        published[index] = true;
                        continue;
                    }

                    if (filesystem_requested)
                    {
                        auto used = config.sessions[index].sandbox_config.use(current);
                        if (used.error) throw sessions::ErrorException(
                            sessions::detail::convert_error<sessions::Error>(std::move(*used.error)));
                    }

                    // Network has no registry primitive of its own. A successful
                    // workspace preparation carrying the requested network policy
                    // satisfies that Session dependency.
                    if (network_requested)
                        network_ready[index] = true;

                    if (network_ready[index]
                        && config.sessions[index].sandbox_config.filesystem_bound())
                    {
                        publish_session(index, std::move(config.sessions[index]));
                        published[index] = true;
                    }
                }
                if (failure && !matched)
                    emit_workspace_failure(workspace, failure);
            }
        }
        catch (...)
        {
            const auto failure = std::current_exception();
            for (std::size_t index = 0; index < config.sessions.size(); ++index)
                if (index >= published.size() || !published[index])
                    publish_session(index, std::move(config.sessions[index]), failure);
        }
        registration_ready_.notify_all();
    }
}
