#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "process.h"
#include "process_internal.h"

#include "../error_schema.h"
#include "appcontainer.h"
#include "job.h"

#include <Windows.h>

#include <array>
#include <chrono>
#include <functional>
#include <stop_token>
#include <string>
#include <utility>
#include <vector>

namespace sandbox::detail::process::windows
{
    process_results run(const process_request& request)
    {
        process_results result;
        DWORD suspended_cleanup_error = ERROR_SUCCESS;
        DWORD io_thread_cleanup_error = ERROR_SUCCESS;
        try
        {
            process_config selected = use_process_config(request);

            if (request.stop_token.stop_requested())
            {
                result.state.cancelled = true;
                return result;
            }

            appcontainer_security security(
                selected.filesystem,
                selected.network);
            unique_handle job = create_process_job();

            pipe_pair stdin_pipe = create_pipe(false);
            pipe_pair stdout_pipe = create_pipe(true);
            pipe_pair stderr_pipe = create_pipe(true);

            const std::array<HANDLE, 3> inherited_handles{
                static_cast<HANDLE>(stdin_pipe.read.get()),
                static_cast<HANDLE>(stdout_pipe.write.get()),
                static_cast<HANDLE>(stderr_pipe.write.get()),
            };
            unique_attribute_list attributes = create_attribute_list(
                security,
                inherited_handles);

            STARTUPINFOEXW startup{};
            startup.StartupInfo.cb = sizeof(startup);
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
            startup.StartupInfo.wShowWindow = SW_HIDE;
            startup.StartupInfo.hStdInput = inherited_handles[0];
            startup.StartupInfo.hStdOutput = inherited_handles[1];
            startup.StartupInfo.hStdError = inherited_handles[2];
            startup.lpAttributeList = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(
                attributes.get());

            std::wstring mutable_command = command_line(request);
            std::vector<wchar_t> command_buffer(
                mutable_command.begin(),
                mutable_command.end());
            command_buffer.push_back(L'\0');

            PROCESS_INFORMATION information{};
            const std::wstring executable = request.executable.wstring();
            const std::wstring working_directory = request.working_directory.wstring();
            const DWORD creation_flags =
                CREATE_SUSPENDED
                | CREATE_NO_WINDOW
                | EXTENDED_STARTUPINFO_PRESENT;

            if (!CreateProcessW(
                    executable.c_str(),
                    command_buffer.data(),
                    nullptr,
                    nullptr,
                    TRUE,
                    creation_flags,
                    nullptr,
                    working_directory.empty() ? nullptr : working_directory.c_str(),
                    &startup.StartupInfo,
                    &information))
            {
                const DWORD code = GetLastError();
                Error failure = sandbox::detail::make_native_error(
                    "CreateProcessW", code, request.executable);
                failure.data.front()["working_directory"] =
                    sandbox::detail::error_path_text(request.working_directory);
                sandbox::detail::throw_error(std::move(failure));
            }

            unique_handle process = own_handle(information.hProcess);
            unique_handle thread = own_handle(information.hThread);
            suspended_process_guard suspended_guard(
                static_cast<HANDLE>(process.get()),
                &suspended_cleanup_error);
            assign_process_to_job(
                static_cast<HANDLE>(job.get()),
                static_cast<HANDLE>(process.get()));

            stdin_pipe.read.reset();
            stdout_pipe.write.reset();
            stderr_pipe.write.reset();

            if (ResumeThread(static_cast<HANDLE>(thread.get())) == static_cast<DWORD>(-1))
            {
                const DWORD error = GetLastError();
                Error failure = sandbox::detail::make_native_error(
                    "ResumeThread",
                    error);
                if (!TerminateJobObject(static_cast<HANDLE>(job.get()), error))
                {
                    Error cleanup = sandbox::detail::make_native_error(
                        "TerminateJobObject",
                        GetLastError());
                    sandbox::detail::throw_error(
                        sandbox::detail::make_error(
                            "resume_process",
                            "operation_failed",
                            "failed to resume sandbox process and terminate its job",
                            nullptr,
                            {std::move(failure), std::move(cleanup)}));
                }
                suspended_guard.release();
                sandbox::detail::throw_error(std::move(failure));
            }
            suspended_guard.release();
            result.state.started = true;

            sandbox::detail::io_failure<DWORD> stdin_error{ERROR_SUCCESS};
            sandbox::detail::io_failure<DWORD> stdout_error{ERROR_SUCCESS};
            sandbox::detail::io_failure<DWORD> stderr_error{ERROR_SUCCESS};
            std::stop_source input_stop;
            joining_thread stdin_writer(
                write_pipe,
                std::move(stdin_pipe.write),
                std::cref(request),
                std::ref(stdin_error), input_stop.get_token());
            stdin_writer.protect_on_unwind(input_stop, static_cast<HANDLE>(job.get()), io_thread_cleanup_error);
            joining_thread stdout_reader(
                read_pipe,
                std::move(stdout_pipe.read),
                std::ref(result.stdout_text),
                std::ref(stdout_error), std::cref(request.stdout_sink));
            stdout_reader.protect_on_unwind(input_stop, static_cast<HANDLE>(job.get()), io_thread_cleanup_error);
            joining_thread stderr_reader(
                read_pipe,
                std::move(stderr_pipe.read),
                std::ref(result.stderr_text),
                std::ref(stderr_error), process_request::output_sink{});
            stderr_reader.protect_on_unwind(input_stop, static_cast<HANDLE>(job.get()), io_thread_cleanup_error);

            const auto deadline = std::chrono::steady_clock::now() + request.timeout;
            DWORD wait = WAIT_TIMEOUT;
            bool io_failed = false;
            for (;;)
            {
                wait = WaitForSingleObject(static_cast<HANDLE>(process.get()), 20);
                if (wait != WAIT_TIMEOUT) break;
                result.state.cancelled = request.stop_token.stop_requested();
                io_failed = stdin_error.failed() || stdout_error.failed() || stderr_error.failed();
                if (result.state.cancelled || io_failed || std::chrono::steady_clock::now() >= deadline) break;
            }

            if (wait == WAIT_TIMEOUT)
            {
                result.state.timed_out = !result.state.cancelled && !io_failed;
                result.state.os_error_before_termination = collect_io_errors(
                    stdin_error,
                    stdout_error,
                    stderr_error);

                if (!TerminateJobObject(
                        static_cast<HANDLE>(job.get()),
                        ERROR_TIMEOUT))
                {
                    result.state.final_error = sandbox::detail::make_native_error(
                        "TerminateJobObject",
                        GetLastError());
                }
                result.state.terminated = true;
                if (WaitForSingleObject(
                        static_cast<HANDLE>(process.get()),
                        INFINITE) == WAIT_FAILED)
                {
                    merge_failure(
                        result.state.final_error,
                        sandbox::detail::make_native_error(
                            "WaitForSingleObject(after termination)",
                            GetLastError()));
                }
            }
            else if (wait == WAIT_FAILED)
            {
                const DWORD error = GetLastError();
                result.state.final_error = sandbox::detail::make_native_error(
                    "WaitForSingleObject",
                    error);
                if (!TerminateJobObject(static_cast<HANDLE>(job.get()), error))
                {
                    merge_failure(
                        result.state.final_error,
                        sandbox::detail::make_native_error(
                            "TerminateJobObject",
                            GetLastError()));
                }
                result.state.terminated = true;
                if (WaitForSingleObject(
                        static_cast<HANDLE>(process.get()),
                        INFINITE) == WAIT_FAILED)
                {
                    merge_failure(
                        result.state.final_error,
                        sandbox::detail::make_native_error(
                            "WaitForSingleObject(after failure termination)",
                            GetLastError()));
                }
            }

            DWORD exit_code = 0;
            if (GetExitCodeProcess(static_cast<HANDLE>(process.get()), &exit_code))
                result.state.exit_code = static_cast<int>(exit_code);
            else
            {
                const DWORD code = GetLastError();
                merge_failure(result.state.final_error,
                    sandbox::detail::make_native_error("GetExitCodeProcess", code));
            }

            input_stop.request_stop();
            stdin_writer.join();
            stdout_reader.join();
            stderr_reader.join();
            if (auto io_failure = collect_io_errors(
                    stdin_error,
                    stdout_error,
                    stderr_error,
                    result.state.os_error_before_termination))
            {
                merge_failure(result.state.final_error, std::move(*io_failure));
            }
            return result;
        }
        catch (...)
        {
            result.state.final_error = attach_suspended_cleanup_error(
                sandbox::detail::capture_exception(
                    "run_process", std::current_exception()),
                suspended_cleanup_error);
            if (io_thread_cleanup_error != ERROR_SUCCESS)
                merge_failure(result.state.final_error,
                    sandbox::detail::make_native_error("TerminateJobObject(unwind)", io_thread_cleanup_error));
            return result;
        }
    }
}
