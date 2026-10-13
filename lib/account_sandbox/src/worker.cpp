#include <account_sandbox>
#include "error/error.h"
#include "windows/resource.h"
#include "windows/identity/identity.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <bcrypt.h>
#include <array>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <memory>
#include <vector>
#include "windows/desktop/desktop.h"
#include "windows/process/arguments.h"
#include "windows/process/diagnostic.h"
#include "windows/process/launch.h"
#include "windows/process/native_launch.h"
#include "windows/process/runner_policy.h"
#include "windows/process/child_stdio.h"
#include "windows/process/executable.h"

namespace account_sandbox
{
using namespace detail;
    int worker_main(int argc, wchar_t** argv)
    {
        const char* stage = "validate_arguments";
        try
        {
            return error_boundary([&]() -> int {
            if (argc != 10 ||
                std::wstring_view(argv[1]) != L"--worker" ||
                std::wstring_view(argv[8]) != L"--args-file")
                invalid("Invalid worker arguments");
            stage = "open_runner_token";
            auto original = current_token();
            stage = "verify_runner_identity";
            if (token_user_sid(original.get()) == argv[3])
                invalid("Worker did not switch Windows account");
            if (enabled_admin(original.get()))
                invalid("Administrative sandbox user is not permitted");
            stage = "parse_restricting_sid";
            auto restrict_sid = parse_sid(argv[2]);
            if (!IsValidSid(restrict_sid.ptr)) invalid("Invalid restricting SID");
            stage = "read_runner_arguments";
            auto prepared = decode_runner_request(read_runner_arguments(argv[4], argv[9]));
            std::unique_ptr<child_stdio> stdio;
            if (!prepared.stdio_names[0].empty()) stdio = std::make_unique<child_stdio>(prepared.stdio_names);
            stage = "open_private_desktop";
            const HDESK opened_desktop = OpenDesktopW(argv[7], 0, FALSE, desktop_participant_access);
            if (!opened_desktop) fail("OpenDesktopW(private desktop)");
            struct desktop_closer
            {
                HDESK value;
                ~desktop_closer() { if (value && !CloseDesktop(value)) record_cleanup("CloseDesktop(worker)", GetLastError()); }
            } desktop_guard{opened_desktop};
            stage = "set_private_desktop_name";
            if (!SetEnvironmentVariableW(L"HH_ACCOUNT_PRIVATE_DESKTOP", argv[7]))
                fail("SetEnvironmentVariableW(private desktop)");
            stage = "resolve_executable_as_account";
            const auto executable = resolve_executable(argv[5],
                prepared.working_directory.empty() ? std::filesystem::path(argv[4]) : prepared.working_directory,
                prepared.executable_path);
            stage = "probe_executable_rx_as_account";
            // Isolate a common ERROR_ACCESS_DENIED cause *before* asking the
            // restricted token to launch: a freshly created account is not a
            // member of CodexSandboxUsers, so host-user Python installs can
            // be inaccessible even when CreateProcessWithLogonW succeeded.
            // This is a read-only probe and does not grant any ACL rights.
            handle executable_access(CreateFileW(executable.c_str(),
                FILE_EXECUTE | FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
            if (!executable_access) fail("CreateFileW(executable execute/read attributes)", executable);
            // Native PSEC enforces filesystem grants independently of broad
            // account/Everyone ACLs. Legacy token modes remain diagnostics.
            stage = "spawn_native_child";
            auto outcome = spawn_native(argv[4], executable, prepared.arguments,
                prepared.read_only, prepared.carveouts, std::stoul(argv[6]), inspection_scope::object_only, stdio.get(),
                prepared.working_directory, prepared.columns, prepared.rows,
                prepared.executable_path, prepared.executable_pathext);
            if (outcome.error) throw ErrorException(std::move(*outcome.error));
            return static_cast<int>(outcome.exit_code);
            });
        }
        catch (const std::exception& error)
        {
            write_runner_diagnostic(argc, argv, stage, error);
            return 120;
        }
    }
}
