#include "create_psec_process.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
PROCESS_INFORMATION create_psec_process(const std::filesystem::path& executable,
        wchar_t* command, DWORD flags, bool inherit_handles, void* environment,
        const std::filesystem::path& cwd, STARTUPINFOEXW& startup)
    {
        PROCESS_INFORMATION info{};
        if (!CreateProcessW(executable.c_str(), command, nullptr, nullptr,
            inherit_handles ? TRUE : FALSE, flags, environment, cwd.c_str(),
            &startup.StartupInfo, &info))
            fail("CreateProcessW(PSEC)", executable);
        return info;
    }
}
