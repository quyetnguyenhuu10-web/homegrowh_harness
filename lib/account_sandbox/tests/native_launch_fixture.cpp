#include "native_launch_fixture.h"
#include "windows/process/run_native.terminal.support_public.h"
#include "windows/process/command_line.h"
#include "windows/process/error_mode.shared_leaf.h"
#include "windows/process/environment.h"
#include "windows/process/child_stdio.h"
#include "windows/process/pseudo_console.h"
#include <memory>
#include "windows/process/startup.h"
#include "windows/process/stdio_io.h"
#include "windows/process/create_psec_process.h"
#include "windows/process/wait_psec_process.h"
#include "windows/process/psec_process_exit_code.h"
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/policy/native_policy.h"
#include "windows/policy/specification.h"
#include "windows/access/path.h"
#include <array>

namespace account_sandbox::detail
{
result spawn_native(const std::filesystem::path& workspace, const std::filesystem::path& executable,
                    const std::vector<std::wstring>& arguments,
                    const std::vector<std::filesystem::path>& read_only,
                    const std::vector<std::filesystem::path>& carveouts, std::uint32_t timeout,
                    inspection_scope scope, child_stdio* stdio,
                    const std::filesystem::path& working_directory, std::uint16_t columns, std::uint16_t rows,
                    const std::wstring& executable_path, const std::wstring& executable_pathext,
                    environment_source environment_source, std::stop_token stop_token, HANDLE io_failure,
                    bool inherit_console, network_access network,
                    const std::filesystem::path& terminal_launcher)
{
    result output;
    try
    {
        if (columns && !inherit_console)
        {
            if (timeout != MAXDWORD || !rows || !stdio)
                invalid("PTY requires streaming stdio and an infinite process timeout");
            return spawn_native_terminal(workspace, executable, arguments, read_only, {}, carveouts, scope,
                                         stdio, working_directory, columns, rows, executable_path,
                                         executable_pathext, environment_source, stop_token, io_failure,
                                         network, terminal_launcher);
        }
        inspected_path inspected(workspace, true, scope);
        const auto& work = inspected.canonical;
        if (work.empty() || !work.is_absolute() || work == work.root_path())
            invalid("Native writable workspace must be an absolute directory below the volume root", work);
        // Retain the component anchors in this orchestrator through the
        // entire lifetime of the PSEC process. No writable-tree scan.
        std::vector<std::unique_ptr<inspected_path>> pinned_paths;
        std::vector<std::filesystem::path> reads;
        for (const auto& selected : read_only)
        {
            if (!selected.is_absolute())
                invalid("Read-only grants must be absolute", selected);
            auto pinned =
                std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected), scope);
            if (pinned->canonical == work)
                invalid("Workspace cannot also be a read-only grant", selected);
            reads.push_back(pinned->canonical);
            pinned_paths.push_back(std::move(pinned));
        }
        for (const auto& selected : carveouts)
        {
            if (!selected.is_absolute())
                invalid("Read-only carveouts must be absolute", selected);
            auto pinned =
                std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected), scope);
            const auto canonical = pinned->canonical;
            if (canonical == work)
                invalid("Cannot deny writes to the workspace root", selected);
            reads.push_back(canonical);
            pinned_paths.push_back(std::move(pinned));
        }
        const auto specification = filesystem_specification(work, reads, network);
        security_environment policy(specification, work);
        const auto& cwd = working_directory.empty() ? work : working_directory;
        auto environment = child_environment(work, executable_path, executable_pathext, environment_source);
        std::unique_ptr<pseudo_console> console;
        if (columns)
        {
            if (!stdio || !rows || timeout != MAXDWORD)
                invalid("PTY requires streaming stdio and an infinite process timeout");
            console = std::make_unique<pseudo_console>(stdio->handles[0].get(), stdio->handles[1].get(),
                                                       stdio->handles[3].get(), columns, rows);
        }
        auto command = command_line(executable, arguments);
        std::vector<wchar_t> mutable_command(command.begin(), command.end());
        mutable_command.push_back(L'\0');
        SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
        handle input;
        handle capture;
        if (!stdio && !inherit_console)
        {
            input = handle(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
                                       OPEN_EXISTING, 0, nullptr));
            if (!input)
                fail("CreateFileW(NUL)");
            const auto capture_path = work / L"sandbox_output.txt";
            capture =
                handle(CreateFileW(capture_path.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                   &security, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
            if (!capture)
                fail("CreateFileW(sandbox_output.txt)", capture_path);
        }
        // A trusted ConPTY launcher already belongs to the terminal Job.
        // Its PSEC child inherits that job and the console; attaching
        // PseudoConsole to the PSEC child again is not supported here.
        handle job;
        if (!inherit_console)
        {
            job = handle(CreateJobObjectW(nullptr, nullptr));
            if (!job)
                fail("CreateJobObjectW");
        }
        if (console)
            console->bind_job(job.get());
        STARTUPINFOW basic{};
        basic.cb = sizeof(basic);
        basic.dwFlags = inherit_console ? 0 : STARTF_USESTDHANDLES;
        basic.hStdInput = stdio ? stdio->handles[0].get() : input.get();
        basic.hStdOutput = stdio ? stdio->handles[1].get() : capture.get();
        basic.hStdError = stdio ? stdio->handles[2].get() : capture.get();
        if (console)
        {
            // ConPTY supplies its console handles. STARTF_USESTDHANDLES
            // with null handles overrides that binding for console clients.
            basic.dwFlags = 0;
            basic.hStdInput = basic.hStdOutput = basic.hStdError = nullptr;
        }
        process_startup startup(basic, job.get(), policy.get(),
                                console || inherit_console ? std::vector<HANDLE>{}
                                : stdio
                                    ? std::vector<HANDLE>{basic.hStdInput, basic.hStdOutput, basic.hStdError}
                                    : std::vector<HANDLE>{input.get(), capture.get()},
                                console ? console->get() : nullptr);
        PROCESS_INFORMATION info{};
        {
            // The orchestrator owns cross-step process-wide error-mode
            // state; the CreateProcess leaf knows only its Windows call.
            child_error_mode dialogs;
            info = create_psec_process(executable, mutable_command.data(),
                                       (console || inherit_console ? 0 : CREATE_NO_WINDOW) |
                                           EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                                       !console, environment.data(), cwd, startup.info);
        }
        handle process(info.hProcess), thread(info.hThread);
        if (console)
        {
            console->attached();
            // ConPTY duplicates these stream ends on child creation.
            // Keeping the originals open in our host can prevent the
            // console pipes from making progress; retain only the PTY
            // control channel (index 3) while the child runs.
            for (unsigned i = 0; i < 3; ++i)
                stdio->handles[i].reset();
        }
        output.started = true;
        if (console)
            console->announce(info.dwProcessId);
        io_stop stop(stop_token);
        const DWORD waited = wait_psec_process(process.get(), stop.event.get(), io_failure, timeout);
        if (waited != WAIT_OBJECT_0)
        {
            const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
            output.native_error = code;
            output.error = native_error("WaitForMultipleObjects(PSEC child)", code,
                                        waited == WAIT_FAILED ? "win32" : "wait_status");
            if (waited == WAIT_TIMEOUT)
                output.error->type = "timeout";
            else if (stop_token.stop_requested())
                output.error->type = "cancelled";
            output.error->data.push_back(
                {{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
            output.message = output.error->message;
            return output;
        }
        output.exit_code = psec_process_exit_code(process.get());
        output.message = "Native filesystem process completed";
        if (output.exit_code)
        {
            output.error = Error{"account_sandbox",
                                 "process",
                                 "process_exit",
                                 "Child exited nonzero",
                                 {{{"exit_code", output.exit_code}}},
                                 {}};
            output.message = output.error->message;
        }
        if (console)
            console->finish(output);
        return output;
    }
    catch (const std::exception& error)
    {
        auto failed = error_result(error, std::move(output.error));
        failed.started = output.started;
        return failed;
    }
}
} // namespace account_sandbox::detail
