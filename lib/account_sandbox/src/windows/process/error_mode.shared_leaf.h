#pragma once
// @shared-leaf-reason: Independent native process launches must share the same
// process-wide error-mode mutex and scoped restoration identity across units.
// @shared-leaf-alternatives: Private copies could create distinct gates; Public
// sequencing cannot replace exception-safe scope restoration. Merging unrelated
// launch operations would couple workflows. This primitive only scopes OS mode.
#include <Windows.h>
#include <mutex>
namespace account_sandbox::detail
{
// For non-interactive sandbox launches, the child inherits the parent
// process error mode unless CREATE_DEFAULT_ERROR_MODE is specified.
// SetThreadErrorMode alone does NOT propagate to child processes.
// Limit the process-wide mode change to the brief CreateProcess call.
struct child_error_mode
{
    static std::mutex& gate()
    {
        static std::mutex value;
        return value;
    }
    std::unique_lock<std::mutex> lock{gate()};
    UINT previous;
    child_error_mode()
        : previous(SetErrorMode(GetErrorMode() | SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX |
                                SEM_NOOPENFILEERRORBOX))
    {
    }
    ~child_error_mode() { SetErrorMode(previous); }
};

} // namespace account_sandbox::detail
