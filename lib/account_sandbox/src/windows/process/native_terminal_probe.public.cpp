#include <account_sandbox>
#include "windows/identity/new_restriction_sid.h"
#include "stdio_bridge.h"
#include "child_stdio.h"
#include "native_terminal_probe.terminal.support_public.h"
#include "command_line.h"
#include "environment.h"
#include "error_mode.shared_leaf.h"
#include "startup.h"
#include "stdio_io.h"
#include "create_psec_process.h"
#include "wait_psec_process.h"
#include "psec_process_exit_code.h"
#include "windows/access/path.h"
#include "windows/policy/specification.h"
#include "windows/policy/native_policy.h"
#include "windows/resource.h"
#include "windows/identity/current_token.h"
#include "windows/identity/token_user_sid.h"
#include "error/error.shared_leaf.h"
#include <memory>
#include <vector>
namespace account_sandbox::testing
{
result native_terminal_probe(const request& request)
{
    detail::cleanup_scope cleanup;
    result output;
    {
        try
        {
            if (!request.terminal)
                detail::invalid("Native PTY probe requires terminal settings");
            const detail::handle token(detail::current_token());
            const auto sid = detail::token_user_sid(token.get());
            detail::stdio_bridge io(request, sid, sid, detail::new_restriction_sid());
            auto clients = std::make_unique<detail::child_stdio>(io.names);
            io.start(GetCurrentProcess(), GetCurrentProcessId());
            if (request.terminal->size.columns)
            {
                if (request.timeout_ms != MAXDWORD || !request.terminal->size.rows || !clients)
                    detail::invalid("PTY requires streaming stdio and an infinite process timeout");
                output = detail::native_terminal_probe_native_terminal(
                    request.workspace, request.executable, request.arguments, request.read_only_paths,
                    request.deny_write_paths, detail::inspection_scope::components, clients.get(),
                    request.working_directory, request.terminal->size.columns, request.terminal->size.rows,
                    {}, {}, detail::environment_source::account_profile, {}, nullptr, request.network, {});
            }
            else
            {
                result spawned;
                try
                {
                    detail::inspected_path inspected(request.workspace, true,
                                                     detail::inspection_scope::components);
                    const auto& work = inspected.canonical;
                    if (work.empty() || !work.is_absolute() || work == work.root_path())
                        detail::invalid(
                            "Native writable workspace must be an absolute directory below the volume root",
                            work);
                    std::vector<std::unique_ptr<detail::inspected_path>> pinned_paths;
                    std::vector<std::filesystem::path> reads;
                    for (const auto& selected : request.read_only_paths)
                    {
                        if (!selected.is_absolute())
                            detail::invalid("Read-only grants must be absolute", selected);
                        auto pinned = std::make_unique<detail::inspected_path>(
                            selected, std::filesystem::is_directory(selected),
                            detail::inspection_scope::components);
                        if (pinned->canonical == work)
                            detail::invalid("Workspace cannot also be a read-only grant", selected);
                        reads.push_back(pinned->canonical);
                        pinned_paths.push_back(std::move(pinned));
                    }
                    for (const auto& selected : request.deny_write_paths)
                    {
                        if (!selected.is_absolute())
                            detail::invalid("Read-only carveouts must be absolute", selected);
                        auto pinned = std::make_unique<detail::inspected_path>(
                            selected, std::filesystem::is_directory(selected),
                            detail::inspection_scope::components);
                        const auto canonical = pinned->canonical;
                        if (canonical == work)
                            detail::invalid("Cannot deny writes to the workspace root", selected);
                        reads.push_back(canonical);
                        pinned_paths.push_back(std::move(pinned));
                    }
                    const auto specification = detail::filesystem_specification(work, reads, request.network);
                    detail::security_environment policy(specification, work);
                    const auto& cwd = request.working_directory.empty() ? work : request.working_directory;
                    auto environment = detail::child_environment(work);
                    auto command = detail::command_line(request.executable, request.arguments);
                    std::vector<wchar_t> mutable_command(command.begin(), command.end());
                    mutable_command.push_back(L'\0');
                    detail::handle job(CreateJobObjectW(nullptr, nullptr));
                    if (!job)
                        detail::fail("CreateJobObjectW");
                    STARTUPINFOW basic{};
                    basic.cb = sizeof(basic);
                    basic.dwFlags = STARTF_USESTDHANDLES;
                    basic.hStdInput = clients->handles[0].get();
                    basic.hStdOutput = clients->handles[1].get();
                    basic.hStdError = clients->handles[2].get();
                    detail::process_startup startup(basic, job.get(), policy.get(),
                                                    {basic.hStdInput, basic.hStdOutput, basic.hStdError});
                    PROCESS_INFORMATION info{};
                    {
                        detail::child_error_mode dialogs;
                        info = detail::create_psec_process(request.executable, mutable_command.data(),
                                                           CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT |
                                                               CREATE_UNICODE_ENVIRONMENT,
                                                           true, environment.data(), cwd, startup.info);
                    }
                    detail::handle process(info.hProcess), thread(info.hThread);
                    spawned.started = true;
                    detail::io_stop stop({});
                    const DWORD waited = detail::wait_psec_process(process.get(), stop.event.get(), nullptr,
                                                                   request.timeout_ms);
                    if (waited != WAIT_OBJECT_0)
                    {
                        const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                        spawned.native_error = code;
                        spawned.error = detail::native_error("WaitForMultipleObjects(PSEC child)", code,
                                                             waited == WAIT_FAILED ? "win32" : "wait_status");
                        if (waited == WAIT_TIMEOUT)
                            spawned.error->type = "timeout";
                        spawned.error->data.push_back(
                            {{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
                        spawned.message = spawned.error->message;
                    }
                    else
                    {
                        spawned.exit_code = detail::psec_process_exit_code(process.get());
                        spawned.message = "Native filesystem process completed";
                        if (spawned.exit_code)
                        {
                            spawned.error = Error{"account_sandbox",
                                                  "process",
                                                  "process_exit",
                                                  "Child exited nonzero",
                                                  {{{"exit_code", spawned.exit_code}}},
                                                  {}};
                            spawned.message = spawned.error->message;
                        }
                    }
                }
                catch (const std::exception& error)
                {
                    auto failed = detail::error_result(error, std::move(spawned.error));
                    failed.started = spawned.started;
                    spawned = std::move(failed);
                }
                output = std::move(spawned);
            }
            clients.reset();
            io.finish(output, false);
        }
        catch (const std::exception& error)
        {
            output = detail::error_result(error, std::move(output.error));
        }
    }
    return cleanup.finish(std::move(output));
}
} // namespace account_sandbox::testing
