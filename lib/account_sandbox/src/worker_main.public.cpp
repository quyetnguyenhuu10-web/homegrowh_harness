#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/identity/current_token.h"
#include "windows/identity/token_user_sid.h"
#include "windows/identity/enabled_admin.h"
#include "windows/identity/parse_sid.h"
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
#include "windows/process/worker_main.terminal.support_public.h"
#include "windows/access/path.h"
#include "windows/policy/specification.h"
#include "windows/policy/native_policy.h"
#include "windows/process/environment.h"
#include "windows/process/command_line.h"
#include "windows/process/error_mode.shared_leaf.h"
#include "windows/process/startup.h"
#include "windows/process/stdio_io.h"
#include "windows/process/create_psec_process.h"
#include "windows/process/wait_psec_process.h"
#include "windows/process/psec_process_exit_code.h"
#include "windows/process/runner_policy.h"
#include "windows/process/child_stdio.h"
#include "windows/process/executable.h"
#include "windows/process/validate_worker_arguments.h"
#include "windows/process/open_worker_executable_access.h"
#include "windows/process/set_worker_private_desktop.h"

namespace account_sandbox
{
using namespace detail;
int worker_main(int argc, wchar_t** argv)
{
    const char* stage = "validate_arguments";
    try
    {
        return error_boundary(
            [&]() -> int
            {
                validate_worker_arguments(argc, argv);
                stage = "open_runner_token";
                handle original(current_token());
                stage = "verify_runner_identity";
                if (token_user_sid(original.get()) == argv[3])
                    invalid("Worker did not switch Windows account");
                if (enabled_admin(original.get()))
                    invalid("Administrative sandbox user is not permitted");
                stage = "parse_restricting_sid";
                local_alloc restrict_sid(parse_sid(argv[2]));
                if (!IsValidSid(restrict_sid.ptr))
                    invalid("Invalid restricting SID");
                stage = "read_runner_arguments";
                auto raw_arguments = read_runner_arguments(argv[4], argv[9]);
                auto prepared = decode_runner_request(std::move(raw_arguments));
                std::unique_ptr<child_stdio> stdio;
                if (!prepared.stdio_names[0].empty())
                    stdio = std::make_unique<child_stdio>(prepared.stdio_names);
                stage = "open_private_desktop";
                const HDESK opened_desktop = OpenDesktopW(argv[7], 0, FALSE, desktop_participant_access);
                if (!opened_desktop)
                    fail("OpenDesktopW(private desktop)");
                struct desktop_closer
                {
                    HDESK value;
                    ~desktop_closer()
                    {
                        if (value && !CloseDesktop(value))
                            record_cleanup("CloseDesktop(worker)", GetLastError());
                    }
                } desktop_guard{opened_desktop};
                stage = "set_private_desktop_name";
                set_worker_private_desktop(argv[7]);
                stage = "resolve_executable_as_account";
                const auto executable =
                    resolve_executable(argv[5],
                                       prepared.working_directory.empty() ? std::filesystem::path(argv[4])
                                                                          : prepared.working_directory,
                                       prepared.executable_path);
                stage = "probe_executable_rx_as_account";
                // Isolate a common ERROR_ACCESS_DENIED cause *before* asking the
                // restricted token to launch: a freshly created account is not a
                // member of CodexSandboxUsers, so host-user Python installs can
                // be inaccessible even when CreateProcessWithLogonW succeeded.
                // This is a read-only probe and does not grant any ACL rights.
                handle executable_access(open_worker_executable_access(executable));
                // Native PSEC enforces filesystem grants independently of broad
                // account/Everyone ACLs. Legacy token modes remain diagnostics.
                stage = "spawn_native_child";
                const auto timeout = static_cast<std::uint32_t>(std::stoul(argv[6]));
                result outcome;
                if (prepared.columns)
                {
                    if (timeout != MAXDWORD || !prepared.rows || !stdio)
                        invalid("PTY requires streaming stdio and an infinite process timeout");
                    outcome = worker_main_native_terminal(
                        argv[4], executable, prepared.arguments, prepared.read_only, prepared.carveouts,
                        inspection_scope::object_only, stdio.get(), prepared.working_directory,
                        prepared.columns, prepared.rows, prepared.executable_path,
                        prepared.executable_pathext, environment_source::account_profile, {}, nullptr,
                        network_access::none, {});
                }
                else
                {
                    try
                    {
                        inspected_path inspected(argv[4], true, inspection_scope::object_only);
                        const auto& work = inspected.canonical;
                        if (work.empty() || !work.is_absolute() || work == work.root_path())
                            invalid("Native writable workspace must be an absolute directory below the "
                                    "volume root",
                                    work);
                        std::vector<std::unique_ptr<inspected_path>> pinned_paths;
                        std::vector<std::filesystem::path> reads;
                        for (const auto& selected : prepared.read_only)
                        {
                            if (!selected.is_absolute())
                                invalid("Read-only grants must be absolute", selected);
                            auto pinned = std::make_unique<inspected_path>(
                                selected, std::filesystem::is_directory(selected),
                                inspection_scope::object_only);
                            if (pinned->canonical == work)
                                invalid("Workspace cannot also be a read-only grant", selected);
                            reads.push_back(pinned->canonical);
                            pinned_paths.push_back(std::move(pinned));
                        }
                        for (const auto& selected : prepared.carveouts)
                        {
                            if (!selected.is_absolute())
                                invalid("Read-only carveouts must be absolute", selected);
                            auto pinned = std::make_unique<inspected_path>(
                                selected, std::filesystem::is_directory(selected),
                                inspection_scope::object_only);
                            const auto canonical = pinned->canonical;
                            if (canonical == work)
                                invalid("Cannot deny writes to the workspace root", selected);
                            reads.push_back(canonical);
                            pinned_paths.push_back(std::move(pinned));
                        }
                        const auto specification =
                            filesystem_specification(work, reads, network_access::none);
                        security_environment policy(specification, work);
                        const auto& cwd =
                            prepared.working_directory.empty() ? work : prepared.working_directory;
                        auto environment =
                            child_environment(work, prepared.executable_path, prepared.executable_pathext,
                                              environment_source::account_profile);
                        auto command = command_line(executable, prepared.arguments);
                        std::vector<wchar_t> mutable_command(command.begin(), command.end());
                        mutable_command.push_back(L'\0');
                        SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
                        handle input;
                        handle capture;
                        if (!stdio)
                        {
                            input =
                                handle(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                                   &security, OPEN_EXISTING, 0, nullptr));
                            if (!input)
                                fail("CreateFileW(NUL)");
                            const auto capture_path = work / L"sandbox_output.txt";
                            capture = handle(CreateFileW(capture_path.c_str(), GENERIC_WRITE,
                                                         FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
                                                         CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
                            if (!capture)
                                fail("CreateFileW(sandbox_output.txt)", capture_path);
                        }
                        handle job(CreateJobObjectW(nullptr, nullptr));
                        if (!job)
                            fail("CreateJobObjectW");
                        STARTUPINFOW basic{};
                        basic.cb = sizeof(basic);
                        basic.dwFlags = STARTF_USESTDHANDLES;
                        basic.hStdInput = stdio ? stdio->handles[0].get() : input.get();
                        basic.hStdOutput = stdio ? stdio->handles[1].get() : capture.get();
                        basic.hStdError = stdio ? stdio->handles[2].get() : capture.get();
                        process_startup startup(
                            basic, job.get(), policy.get(),
                            stdio ? std::vector<HANDLE>{basic.hStdInput, basic.hStdOutput, basic.hStdError}
                                  : std::vector<HANDLE>{input.get(), capture.get()});
                        PROCESS_INFORMATION info{};
                        {
                            child_error_mode dialogs;
                            info = create_psec_process(executable, mutable_command.data(),
                                                       CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT |
                                                           CREATE_UNICODE_ENVIRONMENT,
                                                       true, environment.data(), cwd, startup.info);
                        }
                        handle process(info.hProcess), thread(info.hThread);
                        outcome.started = true;
                        io_stop stop({});
                        const DWORD waited =
                            wait_psec_process(process.get(), stop.event.get(), nullptr, timeout);
                        if (waited != WAIT_OBJECT_0)
                        {
                            const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                            outcome.native_error = code;
                            outcome.error = native_error("WaitForMultipleObjects(PSEC child)", code,
                                                         waited == WAIT_FAILED ? "win32" : "wait_status");
                            if (waited == WAIT_TIMEOUT)
                                outcome.error->type = "timeout";
                            outcome.error->data.push_back(
                                {{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
                            outcome.message = outcome.error->message;
                        }
                        else
                        {
                            outcome.exit_code = psec_process_exit_code(process.get());
                            outcome.message = "Native filesystem process completed";
                            if (outcome.exit_code)
                            {
                                outcome.error = Error{"account_sandbox",
                                                      "process",
                                                      "process_exit",
                                                      "Child exited nonzero",
                                                      {{{"exit_code", outcome.exit_code}}},
                                                      {}};
                                outcome.message = outcome.error->message;
                            }
                        }
                    }
                    catch (const std::exception& error)
                    {
                        auto failed = error_result(error, std::move(outcome.error));
                        failed.started = outcome.started;
                        outcome = std::move(failed);
                    }
                }
                if (outcome.error)
                    throw ErrorException(std::move(*outcome.error));
                return static_cast<int>(outcome.exit_code);
            });
    }
    catch (const std::exception& error)
    {
        write_runner_diagnostic(argc, argv, stage, error);
        return 120;
    }
}
} // namespace account_sandbox
