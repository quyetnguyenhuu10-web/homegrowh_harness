#include "native_launch.h"
#include "native_terminal_launcher.h"
#include "command_line.h"
#include "error_mode.h"
#include "environment.h"
#include "child_stdio.h"
#include "pseudo_console.h"
#include <memory>
#include "startup.h"
#include "stdio_io.h"
#include "error/error.h"
#include "windows/resource.h"
#include "windows/policy/native_policy.h"
#include "windows/access/path.h"
#include <array>

namespace account_sandbox::detail
{
    result spawn_native(const std::filesystem::path& workspace, const std::filesystem::path& executable,
        const std::vector<std::wstring>& arguments, const std::vector<std::filesystem::path>& read_only,
        const std::vector<std::filesystem::path>& carveouts, std::uint32_t timeout, inspection_scope scope,
        child_stdio* stdio, const std::filesystem::path& working_directory, std::uint16_t columns, std::uint16_t rows,
        const std::wstring& executable_path, const std::wstring& executable_pathext,
        environment_source environment_source, std::stop_token stop_token, HANDLE io_failure,
        bool inherit_console, network_access network)
    {
        result output;
        try
        {
            if (columns && !inherit_console)
            {
                if (timeout != MAXDWORD || !rows || !stdio)
                    invalid("PTY requires streaming stdio and an infinite process timeout");
                return spawn_native_terminal(workspace, executable, arguments, read_only,
                    carveouts, scope, stdio, working_directory, columns, rows,
                    executable_path, executable_pathext, environment_source, stop_token, io_failure,
                    network);
            }
            inspected_path inspected(workspace, true, scope);
            const auto& work = inspected.canonical;
            security_environment policy(work, read_only, carveouts, scope, network);
            const auto& cwd = working_directory.empty() ? work : working_directory;
            auto environment = child_environment(work, executable_path, executable_pathext, environment_source);
            std::unique_ptr<pseudo_console> console;
            if (columns) {
                if (!stdio || !rows || timeout != MAXDWORD) invalid("PTY requires streaming stdio and an infinite process timeout");
                console = std::make_unique<pseudo_console>(*stdio, columns, rows);
            }
            auto command = command_line(executable, arguments);
            std::vector<wchar_t> mutable_command(command.begin(), command.end());
            mutable_command.push_back(L'\0');
            SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
            handle input;
            handle capture;
            if (!stdio && !inherit_console) {
            input = handle(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                &security, OPEN_EXISTING, 0, nullptr));
            if (!input) fail("CreateFileW(NUL)");
            const auto capture_path = work / L"sandbox_output.txt";
            capture = handle(CreateFileW(capture_path.c_str(), GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE, &security, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
            if (!capture) fail("CreateFileW(sandbox_output.txt)", capture_path);
            }
            // A trusted ConPTY launcher already belongs to the terminal Job.
            // Its PSEC child inherits that job and the console; attaching
            // PseudoConsole to the PSEC child again is not supported here.
            handle job;
            if (!inherit_console) {
                job = handle(CreateJobObjectW(nullptr, nullptr));
                if (!job) fail("CreateJobObjectW");
            }
            if (console) console->bind_job(job.get());
            STARTUPINFOW basic{};
            basic.cb = sizeof(basic);
            basic.dwFlags = inherit_console ? 0 : STARTF_USESTDHANDLES;
            basic.hStdInput = stdio ? stdio->handles[0].get() : input.get();
            basic.hStdOutput = stdio ? stdio->handles[1].get() : capture.get();
            basic.hStdError = stdio ? stdio->handles[2].get() : capture.get();
            if (console) {
                // ConPTY supplies its console handles. STARTF_USESTDHANDLES
                // with null handles overrides that binding for console clients.
                basic.dwFlags = 0;
                basic.hStdInput = basic.hStdOutput = basic.hStdError = nullptr;
            }
            process_startup startup(basic, job.get(), policy.get(), console || inherit_console ? std::vector<HANDLE>{} : stdio
                ? std::vector<HANDLE>{basic.hStdInput, basic.hStdOutput, basic.hStdError}
                : std::vector<HANDLE>{input.get(), capture.get()}, console ? console->get() : nullptr);
            PROCESS_INFORMATION info{};
            {
                child_error_mode dialogs;
                if (!CreateProcessW(executable.c_str(), mutable_command.data(), nullptr, nullptr,
                    console ? FALSE : TRUE,
                    (console || inherit_console ? 0 : CREATE_NO_WINDOW)
                        | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                    environment.data(), cwd.c_str(),
                    &startup.info.StartupInfo, &info)) fail("CreateProcessW(PSEC)", executable);
            }
            handle process(info.hProcess), thread(info.hThread);
            if (console)
            {
                console->attached();
                // ConPTY duplicates these stream ends on child creation.
                // Keeping the originals open in our host can prevent the
                // console pipes from making progress; retain only the PTY
                // control channel (index 3) while the child runs.
                for (unsigned i = 0; i < 3; ++i) stdio->handles[i] = handle{};
            }
            output.started = true;
            if (console) console->announce(info.dwProcessId);
            io_stop stop(stop_token);
            const HANDLE waits[]{process.get(), stop.event.get(), io_failure ? io_failure : stop.event.get()};
            const DWORD waited = WaitForMultipleObjects(io_failure ? 3 : 2, waits, FALSE, timeout);
            if (waited != WAIT_OBJECT_0)
            {
                const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                output.native_error = code;
                output.error = native_error("WaitForMultipleObjects(PSEC child)", code,
                    waited == WAIT_FAILED ? "win32" : "wait_status");
                if (waited == WAIT_TIMEOUT) output.error->type = "timeout";
                else if (stop_token.stop_requested()) output.error->type = "cancelled";
                output.error->data.push_back({{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
                output.message = output.error->message;
                return output;
            }
            DWORD exit_code = 0;
            if (!GetExitCodeProcess(process.get(), &exit_code)) fail("GetExitCodeProcess(PSEC child)");
            output.exit_code = exit_code;
            output.message = "Native filesystem process completed";
            if (output.exit_code)
            {
                output.error = Error{"account_sandbox", "process", "process_exit", "Child exited nonzero",
                    {{{"exit_code", output.exit_code}}}, {}};
                output.message = output.error->message;
            }
            if (console) console->finish(output);
            return output;
        }
        catch (const std::exception& error)
        {
            auto failed = error_result(error, std::move(output.error));
            failed.started = output.started;
            return failed;
        }
    }
}
