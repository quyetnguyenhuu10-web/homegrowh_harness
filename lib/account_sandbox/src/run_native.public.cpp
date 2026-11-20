#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/identity/new_restriction_sid.h"
#include "windows/resource.h"
#include "windows/identity/current_token.h"
#include "windows/identity/token_user_sid.h"
#include "windows/identity/enabled_admin.h"
#include "windows/process/child_stdio.h"
#include "windows/process/environment.h"
#include "windows/process/executable.h"
#include "windows/process/run_native.terminal.support_public.h"
#include "windows/process/command_line.h"
#include "windows/process/error_mode.shared_leaf.h"
#include "windows/process/startup.h"
#include "windows/process/stdio_io.h"
#include "windows/process/create_psec_process.h"
#include "windows/process/wait_psec_process.h"
#include "windows/process/psec_process_exit_code.h"
#include "windows/policy/specification.h"
#include "windows/policy/native_policy.h"
#include "windows/access/path.h"
#include "windows/process/stdio_bridge.h"
#include "windows/process/validate_native_run_request.h"
#include <memory>
#include <vector>

namespace account_sandbox
{
namespace
{
result run_impl(const native_request& request, bool sandboxed)
{
    detail::cleanup_scope cleanup;
    result output;
    // Scope resource owners before reading cleanup errors.
    {
        try
        {
            detail::validate_native_run_request(request);
            const detail::handle token(detail::current_token());
            if (sandboxed && detail::enabled_admin(token.get()))
                detail::invalid("Native sandbox requires a non-elevated caller");
            const auto sid = detail::token_user_sid(token.get());
            const auto path = detail::environment_value(L"PATH");
            const auto extensions = detail::environment_value(L"PATHEXT");
            const auto cwd =
                request.working_directory.empty() ? request.workspace : request.working_directory;
            const auto executable = detail::resolve_executable(request.executable, cwd, path);
            std::unique_ptr<detail::stdio_bridge> bridge;
            std::unique_ptr<detail::child_stdio> clients;
            if (request.terminal || request.stdin_source.read || request.stdout_sink.write ||
                request.stderr_sink.write || !request.stdin_data.empty())
            {
                bridge =
                    std::make_unique<detail::stdio_bridge>(request, sid, sid, detail::new_restriction_sid());
                clients = std::make_unique<detail::child_stdio>(bridge->names);
                bridge->start(GetCurrentProcess(), GetCurrentProcessId());
            }
            const auto columns = request.terminal ? request.terminal->size.columns : 0;
            const auto rows = request.terminal ? request.terminal->size.rows : 0;
            if (columns)
            {
                if (request.timeout_ms != MAXDWORD || !rows || !clients)
                    detail::invalid("PTY requires streaming stdio and an infinite process timeout");
                output = detail::spawn_native_terminal(
                    request.workspace, executable, request.arguments, request.read_only_paths,
                    request.write_paths, request.deny_write_paths, detail::inspection_scope::components,
                    clients.get(), cwd, columns, rows, path, extensions,
                    detail::environment_source::caller_system, request.stop_token,
                    bridge ? bridge->failed.get() : nullptr, request.network, request.terminal_launcher,
                    request.workspace_read_only, request.host_loopback, sandboxed);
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
                    std::vector<std::filesystem::path> writes;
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
                    for (const auto& selected : request.write_paths)
                    {
                        if (!selected.is_absolute())
                            detail::invalid("Write grants must be absolute", selected);
                        auto pinned = std::make_unique<detail::inspected_path>(
                            selected, std::filesystem::is_directory(selected),
                            detail::inspection_scope::components);
                        const auto& target = pinned->canonical;
                        if (target == target.root_path())
                            detail::invalid("Write grant cannot cover a volume root", selected);
                        writes.push_back(target);
                        pinned_paths.push_back(std::move(pinned));
                    }
                    std::unique_ptr<detail::security_environment> policy;
                    if (sandboxed)
                    {
                        const auto specification = detail::filesystem_specification(
                            work, reads, request.network, writes, request.workspace_read_only,
                            request.host_loopback);
                        policy = std::make_unique<detail::security_environment>(specification, work);
                    }
                    auto environment = detail::child_environment(work, path, extensions,
                                                                 detail::environment_source::caller_system,
                                                                 request.environment_overrides);
                    auto command = request.windows_command_line.empty()
                                       ? detail::command_line(executable, request.arguments)
                                       : request.windows_command_line;
                    std::vector<wchar_t> mutable_command(command.begin(), command.end());
                    mutable_command.push_back(L'\0');
                    SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
                    detail::handle input;
                    detail::handle capture;
                    if (!clients)
                    {
                        input = detail::handle(CreateFileW(L"NUL", GENERIC_READ,
                                                           FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
                                                           OPEN_EXISTING, 0, nullptr));
                        if (!input)
                            detail::fail("CreateFileW(NUL)");
                        const auto capture_path = work / L"sandbox_output.txt";
                        capture = detail::handle(CreateFileW(capture_path.c_str(), GENERIC_WRITE,
                                                             FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
                                                             CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
                        if (!capture)
                            detail::fail("CreateFileW(sandbox_output.txt)", capture_path);
                    }
                    detail::handle job(CreateJobObjectW(nullptr, nullptr));
                    if (!job)
                        detail::fail("CreateJobObjectW");
                    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
                    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    if (!SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation, &limits,
                                                 sizeof(limits)))
                        detail::fail("SetInformationJobObject(KILL_ON_JOB_CLOSE)");
                    STARTUPINFOW basic{};
                    basic.cb = sizeof(basic);
                    basic.dwFlags = STARTF_USESTDHANDLES;
                    basic.hStdInput = clients ? clients->handles[0].get() : input.get();
                    basic.hStdOutput = clients ? clients->handles[1].get() : capture.get();
                    basic.hStdError = clients ? clients->handles[2].get() : capture.get();
                    detail::process_startup startup(
                        basic, job.get(), policy ? policy->get() : nullptr,
                        clients ? std::vector<HANDLE>{basic.hStdInput, basic.hStdOutput, basic.hStdError}
                                : std::vector<HANDLE>{input.get(), capture.get()});
                    PROCESS_INFORMATION info{};
                    {
                        detail::child_error_mode dialogs;
                        info = detail::create_psec_process(executable, mutable_command.data(),
                                                           CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT |
                                                               CREATE_UNICODE_ENVIRONMENT,
                                                           true, environment.data(), cwd, startup.info);
                    }
                    detail::handle process(info.hProcess), thread(info.hThread);
                    spawned.started = true;
                    if (request.terminal && request.terminal->started.write)
                    {
                        auto callback = request.terminal->started.write(request.terminal->started.context,
                                                                        info.dwProcessId);
                        if (callback.error)
                            throw ErrorException(std::move(*callback.error));
                        if (!callback)
                            detail::invalid("Native pipe started callback returned no value or error");
                    }
                    detail::io_stop stop(request.stop_token);
                    const DWORD waited = detail::wait_psec_process(process.get(), stop.event.get(),
                                                                   bridge ? bridge->failed.get() : nullptr,
                                                                   request.timeout_ms);
                    if (waited != WAIT_OBJECT_0)
                    {
                        const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                        spawned.native_error = code;
                        spawned.error = detail::native_error("WaitForMultipleObjects(PSEC child)", code,
                                                             waited == WAIT_FAILED ? "win32" : "wait_status");
                        if (waited == WAIT_TIMEOUT)
                            spawned.error->type = "timeout";
                        else if (request.stop_token.stop_requested())
                            spawned.error->type = "cancelled";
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
            if (bridge)
                bridge->finish(output, bool(output.error));
        }
        catch (const std::exception& error)
        {
            auto failure = detail::error_result(error, std::move(output.error));
            output = std::move(failure);
        }
    }
    return cleanup.finish(std::move(output));
}
} // namespace

result run_native(const native_request& request) { return run_impl(request, true); }
result run_unsandboxed(const native_request& request) { return run_impl(request, false); }
} // namespace account_sandbox
