#include "validate_account_run_request.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
void validate_account_run_request(const request& request)
    {
        if (request.workspace.empty() || !std::filesystem::is_directory(request.workspace))
            invalid("Workspace must exist and be a directory");
        if (request.runner.empty() || request.executable.empty())
            invalid("Runner and executable are required");
        if (request.identity.password.empty())
            invalid("Sandbox account credentials are required");
        if (request.network != network_access::none)
            invalid("Separate-account request.network is not supported; use acquire_network_policy()");
        if (request.host_loopback)
            invalid("Separate-account request.host_loopback is not supported; use native PSEC");
        if (request.terminal && (request.timeout_ms != MAXDWORD || !request.terminal->size.columns || !request.terminal->size.rows
            || request.terminal->size.columns > 32767 || request.terminal->size.rows > 32767))
            invalid("PTY requires valid dimensions and an infinite process timeout");
    }
}
