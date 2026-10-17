#include "full_account_controls.h"
#include "../src/error/error.shared_leaf.h"
#include "../src/windows/resource.h"
#include "windows/process/command_line.h"
#include <Windows.h>
#include <Sddl.h>

namespace account_sandbox::test_controls
{
    using namespace detail;
    namespace fs = std::filesystem;
    void allow_outside_fixture(const fs::path& root)
    {
        if (root.filename() != L"outside_open" ||
            !root.parent_path().filename().wstring().starts_with(L"hh_full_account_"))
            invalid("Outside control ACL requires a disposable account fixture", root);
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"D:(A;OICI;FA;;;WD)",
            SDDL_REVISION_1, &descriptor, nullptr)) fail("ConvertStringSecurityDescriptorToSecurityDescriptorW(control)");
        local_alloc owned{descriptor};
        if (!SetFileSecurityW(root.c_str(), DACL_SECURITY_INFORMATION, descriptor))
            fail("SetFileSecurityW(outside control)", root);
    }
    int control_child(const fs::path& target)
    {
        if (target.filename() != L"normal_control.txt" || target.parent_path().filename() != L"outside_open" ||
            !target.parent_path().parent_path().filename().wstring().starts_with(L"hh_full_account_"))
            invalid("Unrecognized outside control fixture", target);
        handle output(CreateFileW(target.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
            CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (!output) fail("CreateFileW(normal account control)", target);
        constexpr char marker[] = "NORMAL_ACCOUNT_WRITE_OK";
        DWORD written = 0;
        if (!WriteFile(output.get(), marker, sizeof(marker) - 1, &written, nullptr))
            fail("WriteFile(normal account control)", target);
        if (written != sizeof(marker) - 1) invalid("Short control write", target);
        return 0;
    }
    void normal_account_write(const account& identity, const fs::path& driver, const fs::path& target)
    {
        auto command = command_line(driver, {L"--outside-control", target.wstring()});
        std::vector<wchar_t> arguments(command.begin(), command.end()); arguments.push_back(L'\0');
        STARTUPINFOW startup{}; startup.cb = sizeof(startup);
        PROCESS_INFORMATION info{};
        if (!CreateProcessWithLogonW(identity.name.c_str(), identity.domain.c_str(), identity.password.c_str(),
            0, driver.c_str(), arguments.data(), CREATE_NO_WINDOW, nullptr,
            driver.parent_path().c_str(), &startup, &info)) fail("CreateProcessWithLogonW(normal account control)");
        handle process(info.hProcess), thread(info.hThread);
        const DWORD waited = WaitForSingleObject(process.get(), 10000);
        if (waited != WAIT_OBJECT_0) throw failure("WaitForSingleObject(normal account control)",
            waited == WAIT_TIMEOUT ? WAIT_TIMEOUT : GetLastError());
        DWORD exit_code = 0;
        if (!GetExitCodeProcess(process.get(), &exit_code)) fail("GetExitCodeProcess(normal account control)");
        if (exit_code) throw ErrorException({"account_sandbox_test", "outside_control", "process_exit",
            "Normal account control failed", {{{"exit_code", exit_code}}}, {}});
    }
}
