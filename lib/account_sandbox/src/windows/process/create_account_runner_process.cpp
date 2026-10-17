#include "create_account_runner_process.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
PROCESS_INFORMATION create_account_runner_process(const request& request,
        const std::filesystem::path& runner, const std::filesystem::path& workspace,
        std::vector<wchar_t>& command)
    {
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        PROCESS_INFORMATION info{};
        if (!CreateProcessWithLogonW(request.identity.name.c_str(), request.identity.domain.c_str(),
            request.identity.password.c_str(), LOGON_WITH_PROFILE, runner.c_str(), command.data(),
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, nullptr, workspace.c_str(), &startup, &info))
            fail("CreateProcessWithLogonW");
        return info;
    }
}
