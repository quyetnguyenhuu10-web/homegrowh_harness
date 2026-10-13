#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>

#include <iomanip>
#include <iostream>

int wmain()
{
    // Pure feature detection: do not instantiate a sandbox, modify ACLs,
    // provision an account, or execute an untrusted program.
    HMODULE module = LoadLibraryExW(
        L"processmodel.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!module)
    {
        std::cout << "PSEC_PROCESSMODEL=UNAVAILABLE win32=" << GetLastError() << '\n';
        return 0;
    }

    constexpr const char* exports[]{
        "Experimental_CreateProcessInSandbox",
        "Experimental_CreateProcessAsUserInSandbox",
        "QueryProcessSecurityEnvironmentSupport",
        "CreateProcessSecurityEnvironment",
    };
    for (const char* name : exports)
    {
        const auto available = GetProcAddress(module, name) != nullptr;
        std::cout << name << '=' << (available ? "AVAILABLE" : "UNAVAILABLE") << '\n';
    }
    // The public processmodel.h API declares an HRESULT return and a pointer
    // to a 64-bit support-flags mask, matching the native PSEC API.
    // Dynamic resolution is necessary with the installed older Windows SDK.
    using query_support_fn = HRESULT(WINAPI*)(UINT64*);
    auto* query = reinterpret_cast<query_support_fn>(
        GetProcAddress(module, "QueryProcessSecurityEnvironmentSupport"));
    if (query)
    {
        UINT64 flags = 0;
        const HRESULT result = query(&flags);
        std::cout << "PSEC_SUPPORT_QUERY_HRESULT=0x" << std::hex
                  << static_cast<unsigned long>(result) << std::dec << '\n';
        if (SUCCEEDED(result))
        {
            std::cout << "PSEC_SUPPORT_FLAGS=" << flags << '\n';
            std::cout << "PSEC_SUPPORT_FS_DENY="
                      << ((flags & 1u) ? "REPORTED" : "NOT_REPORTED") << '\n';
        }
    }
    FreeLibrary(module);
    std::cout << "PSEC_POLICY_ENFORCEMENT=NOT_TESTED\n";
    return 0;
}
