#pragma once

#include <account_sandbox>

namespace tool_dispatcher::native
{
    // Session-owned current-user process runner for the twenty explicitly named
    // Computer Use tools only. No PSEC token, filesystem or network sandbox.
    // Retains native_request's streaming input/output and cancellation contract.
    account_sandbox::result run_unrestricted_tool_runtime(const account_sandbox::native_request& launch_request);
}
