#include "read_runner_environment.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
std::wstring read_runner_environment(const wchar_t* name, const char* error_operation)
    {
        const DWORD needed = GetEnvironmentVariableW(name, nullptr, 0);
        if (!needed) return {};
        std::wstring value(needed, L'\0');
        const DWORD read = GetEnvironmentVariableW(name, value.data(), needed);
        if (!read || read >= needed) fail(error_operation);
        value.resize(read);
        return value;
    }
}
