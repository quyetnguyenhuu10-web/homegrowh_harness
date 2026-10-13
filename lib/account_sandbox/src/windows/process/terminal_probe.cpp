#include <account_sandbox>
#include "stdio_bridge.h"
#include "child_stdio.h"
#include "native_launch.h"
#include "windows/identity/identity.h"
#include "error/error.h"
namespace account_sandbox::testing
{
    result native_terminal_probe(const request& request)
    {
        detail::cleanup_scope cleanup;
        const auto operation = [&]() -> result {
            try {
                if (!request.terminal) detail::invalid("Native PTY probe requires terminal settings");
                const auto token = detail::current_token();
                const auto sid = detail::token_user_sid(token.get());
                detail::stdio_bridge io(request, sid, sid);
                auto clients = std::make_unique<detail::child_stdio>(io.names);
                io.start(GetCurrentProcess(), GetCurrentProcessId());
                auto result = detail::spawn_native(request.workspace, request.executable, request.arguments,
                    request.read_only_paths, request.deny_write_paths, request.timeout_ms,
                    detail::inspection_scope::components, clients.get(), request.working_directory,
                    request.terminal->size.columns, request.terminal->size.rows,
                    {}, {}, detail::environment_source::account_profile, {}, nullptr,
                    false, request.network);
                clients.reset();
                io.finish(result, false);
                return result;
            } catch (const std::exception& error) { return detail::error_result(error); }
        };
        return cleanup.finish(operation());
    }
}
