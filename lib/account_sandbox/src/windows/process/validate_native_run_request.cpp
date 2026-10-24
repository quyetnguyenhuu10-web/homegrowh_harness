#include "validate_native_run_request.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
void validate_native_run_request(const native_request& request)
    {
        if (request.stop_token.stop_requested())
            throw ErrorException({"account_sandbox", "run_native", "cancelled", "Native launch was cancelled", {}, {}});
        if (request.executable.empty()) invalid("A command is required");
        if (request.network != network_access::none && request.network != network_access::internet_client)
            invalid("Invalid native PSEC network access");
        if (request.terminal && (request.timeout_ms != MAXDWORD
            || (bool(request.terminal->size.columns) != bool(request.terminal->size.rows))
            || request.terminal->size.columns > 32767
            || request.terminal->size.rows > 32767))
            invalid("Native stream requires either PTY dimensions or zero-sized pipe mode, and an infinite process timeout");
    }
}
