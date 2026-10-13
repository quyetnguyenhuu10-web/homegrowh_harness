#include <account_sandbox>
#include "error/error.h"
#include "windows/identity/identity.h"
#include "windows/process/child_stdio.h"
#include "windows/process/environment.h"
#include "windows/process/executable.h"
#include "windows/process/native_launch.h"
#include "windows/process/stdio_bridge.h"
#include <memory>

namespace account_sandbox
{
    result run_native(const native_request& request)
    {
        detail::cleanup_scope cleanup;
        const auto operation = [&]() -> result {
            result output;
            try {
                if (request.stop_token.stop_requested())
                    throw ErrorException({"account_sandbox", "run_native", "cancelled", "Native launch was cancelled", {}, {}});
                if (request.executable.empty()) detail::invalid("A command is required");
                if (request.network != network_access::none &&
                    request.network != network_access::internet_client)
                    detail::invalid("Invalid native PSEC network access");
                if (request.terminal && (request.timeout_ms != MAXDWORD || !request.terminal->size.columns
                    || !request.terminal->size.rows || request.terminal->size.columns > 32767
                    || request.terminal->size.rows > 32767))
                    detail::invalid("PTY requires valid dimensions and an infinite process timeout");
                const auto token = detail::current_token();
                if (detail::enabled_admin(token.get())) detail::invalid("Native sandbox requires a non-elevated caller");
                const auto sid = detail::token_user_sid(token.get());
                const auto path = detail::environment_value(L"PATH");
                const auto extensions = detail::environment_value(L"PATHEXT");
                const auto cwd = request.working_directory.empty() ? request.workspace : request.working_directory;
                const auto executable = detail::resolve_executable(request.executable, cwd, path);
                std::unique_ptr<detail::stdio_bridge> bridge;
                std::unique_ptr<detail::child_stdio> clients;
                if (request.terminal || request.stdin_source.read || request.stdout_sink.write
                    || request.stderr_sink.write || !request.stdin_data.empty()) {
                    bridge = std::make_unique<detail::stdio_bridge>(request, sid, sid);
                    clients = std::make_unique<detail::child_stdio>(bridge->names);
                    bridge->start(GetCurrentProcess(), GetCurrentProcessId());
                }
                output = detail::spawn_native(request.workspace, executable, request.arguments,
                    request.read_only_paths, request.deny_write_paths, request.timeout_ms,
                    detail::inspection_scope::components, clients.get(), cwd,
                    request.terminal ? request.terminal->size.columns : 0,
                    request.terminal ? request.terminal->size.rows : 0, path, extensions,
                    detail::environment_source::caller_system, request.stop_token,
                    bridge ? bridge->failed.get() : nullptr, false, request.network);
                clients.reset();
                if (bridge) bridge->finish(output, bool(output.error));
                return output;
            } catch (const std::exception& error) { return detail::error_result(error, std::move(output.error)); }
        };
        return cleanup.finish(operation());
    }
}
