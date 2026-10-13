#include "../process.h"
#include "streams.h"

#include "../../error/error.h"

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <Windows.h>

#include <algorithm>
#include <array>
#include <cstdlib>
#include <limits>
#include <memory>
#include <string_view>
#include <thread>

namespace tool_runtime::detail::process
{
    namespace
    {
        class inherited_handles final
        {
            std::vector<std::uintptr_t> storage_;
            std::array<HANDLE, 3> handles_;
            bool initialized_ = false;
        public:
            STARTUPINFOEXW startup{};
            inherited_handles(HANDLE input, HANDLE output, HANDLE error) : handles_{input, output, error}
            {
                SIZE_T bytes = 0;
                if (InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes)
                    || GetLastError() != ERROR_INSUFFICIENT_BUFFER || !bytes)
                    throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), "InitializeProcThreadAttributeList(size)");
                storage_.resize((bytes + sizeof(std::uintptr_t) - 1) / sizeof(std::uintptr_t));
                startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
                if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &bytes))
                    throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), "InitializeProcThreadAttributeList");
                initialized_ = true;
                if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    handles_.data(), sizeof(handles_), nullptr, nullptr)) {
                    const auto code = GetLastError();
                    DeleteProcThreadAttributeList(startup.lpAttributeList); initialized_ = false;
                    throw std::system_error(static_cast<int>(code), std::system_category(), "UpdateProcThreadAttribute(HandleList)");
                }
                startup.StartupInfo.cb = sizeof(startup);
                startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
                startup.StartupInfo.wShowWindow = SW_HIDE;
                startup.StartupInfo.hStdInput = input; startup.StartupInfo.hStdOutput = output; startup.StartupInfo.hStdError = error;
            }
            ~inherited_handles() { if (initialized_) DeleteProcThreadAttributeList(startup.lpAttributeList); }
        };
        std::optional<Error> make_pipe(
            pipe_pair& pipe,
            bool parent_reads,
            std::string_view stream,
            DWORD& read_close_error,
            DWORD& write_close_error)
        {
            SECURITY_ATTRIBUTES attributes{};
            attributes.nLength = sizeof(attributes);
            attributes.bInheritHandle = TRUE;
            HANDLE read = nullptr;
            HANDLE write = nullptr;
            if (!CreatePipe(&read, &write, &attributes, 0))
            {
                const DWORD code = GetLastError();
                return win32_error("create_pipe", "CreatePipe", code, {{"stream", stream}});
            }
            pipe.read = unique_handle(read, handle_closer{&read_close_error});
            pipe.write = unique_handle(write, handle_closer{&write_close_error});
            HANDLE parent = parent_reads
                ? static_cast<HANDLE>(pipe.read.get())
                : static_cast<HANDLE>(pipe.write.get());
            if (!SetHandleInformation(parent, HANDLE_FLAG_INHERIT, 0))
            {
                const DWORD code = GetLastError();
                return win32_error("configure_pipe", "SetHandleInformation", code, {{"stream", stream}});
            }
            return std::nullopt;
        }

        Result<std::wstring> utf8_to_wide(const std::string& value)
        {
            if (value.empty())
                return Result<std::wstring>::success(std::wstring{});
            if (value.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
                return Result<std::wstring>::failure(make_error(
                    "encode_argument", "validation_error", "Argument exceeds the conversion API size limit",
                    {{"api", "MultiByteToWideChar"}, {"size", value.size()}}));
            const int size = MultiByteToWideChar(
                CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), nullptr, 0);
            if (size <= 0)
            {
                const DWORD code = GetLastError();
                return Result<std::wstring>::failure(win32_error(
                    "encode_argument", "MultiByteToWideChar", code));
            }
            std::wstring output(static_cast<std::size_t>(size), L'\0');
            if (MultiByteToWideChar(
                    CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), output.data(), size) != size)
            {
                const DWORD code = GetLastError();
                return Result<std::wstring>::failure(win32_error(
                    "encode_argument", "MultiByteToWideChar", code));
            }
            return Result<std::wstring>::success(std::move(output));
        }

        std::wstring quote(std::wstring_view argument)
        {
            if (!argument.empty() && argument.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
                return std::wstring(argument);
            std::wstring output(1, L'"');
            std::size_t backslashes = 0;
            for (wchar_t value : argument)
            {
                if (value == L'\\')
                {
                    ++backslashes;
                    continue;
                }
                if (value == L'"')
                {
                    output.append(backslashes * 2 + 1, L'\\');
                    output.push_back(L'"');
                    backslashes = 0;
                    continue;
                }
                output.append(backslashes, L'\\');
                backslashes = 0;
                output.push_back(value);
            }
            output.append(backslashes * 2, L'\\');
            output.push_back(L'"');
            return output;
        }

        Result<std::wstring> command_line(
            const std::filesystem::path& executable,
            const std::vector<std::string>& arguments)
        {
            std::wstring output = quote(executable.wstring());
            for (std::size_t index = 0; index < arguments.size(); ++index)
            {
                auto argument = utf8_to_wide(arguments[index]);
                if (argument.error)
                {
                    argument.error->data.push_back({{"argument_index", index}, {"argument", text_payload(arguments[index])}});
                    return Result<std::wstring>::failure(std::move(*argument.error));
                }
                output.push_back(L' ');
                output += quote(*argument.value);
            }
            return Result<std::wstring>::success(std::move(output));
        }

    }

    result run_platform(
        const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory,
        const std::string& stdin_data,
        std::chrono::milliseconds timeout,
        std::size_t max_output_bytes)
    {
        result output;
        std::array<DWORD, 8> close_errors{};
        std::array<std::optional<Error>, 3> stream_errors;
        DWORD process_id = 0;
        bool finished = false;
        const auto execute = [&]
        {
            try
            {
                pipe_pair stdin_pipe;
                pipe_pair stdout_pipe;
                pipe_pair stderr_pipe;
                if (auto error = make_pipe(stdin_pipe, false, "stdin", close_errors[0], close_errors[1]))
                {
                    output.error = std::move(error);
                    return;
                }
                if (auto error = make_pipe(stdout_pipe, true, "stdout", close_errors[2], close_errors[3]))
                {
                    output.error = std::move(error);
                    return;
                }
                if (auto error = make_pipe(stderr_pipe, true, "stderr", close_errors[4], close_errors[5]))
                {
                    output.error = std::move(error);
                    return;
                }
                auto command = command_line(executable, arguments);
                if (command.error)
                {
                    output.error = std::move(command.error);
                    return;
                }
                inherited_handles inherited(static_cast<HANDLE>(stdin_pipe.read.get()),
                    static_cast<HANDLE>(stdout_pipe.write.get()), static_cast<HANDLE>(stderr_pipe.write.get()));
                PROCESS_INFORMATION information{};
                const std::wstring executable_wide = executable.wstring();
                const std::wstring directory_wide = working_directory.wstring();
                if (!CreateProcessW(executable_wide.c_str(), command.value->data(), nullptr, nullptr,
                        TRUE, CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr,
                        working_directory.empty() ? nullptr : directory_wide.c_str(), &inherited.startup.StartupInfo, &information))
                {
                    const DWORD code = GetLastError();
                    output.error = win32_error("start_process", "CreateProcessW", code);
                    return;
                }
                unique_handle process(information.hProcess, handle_closer{&close_errors[6]});
                unique_handle thread(information.hThread, handle_closer{&close_errors[7]});
                output.started = true;
                process_id = information.dwProcessId;
                stdin_pipe.read.reset();
                stdout_pipe.write.reset();
                stderr_pipe.write.reset();
                stream_pumps pumps(stream_errors);
                pumps.start(std::move(stdin_pipe.write), std::move(stdout_pipe.read), std::move(stderr_pipe.read),
                    stdin_data, output, max_output_bytes);
                const DWORD wait = WaitForSingleObject(static_cast<HANDLE>(process.get()),
                    timeout == std::chrono::milliseconds::zero() ? INFINITE
                        : static_cast<DWORD>(timeout.count()));
                if (wait == WAIT_TIMEOUT)
                {
                    output.timed_out = true;
                    output.error = make_error("wait_process", "timeout", "Process wait exceeded its timeout",
                        {{"api", "WaitForSingleObject"}, {"code", wait}, {"category", "wait_status"},
                            {"process_id", information.dwProcessId}, {"process_may_be_running", true}});
                    return;
                }
                if (wait == WAIT_FAILED)
                {
                    const DWORD code = GetLastError();
                    output.error = win32_error("wait_process", "WaitForSingleObject", code);
                    return;
                }
                if (wait != WAIT_OBJECT_0 && !output.timed_out)
                {
                    output.error = make_error("wait_process", "protocol_error", "Unexpected process wait result",
                        {{"api", "WaitForSingleObject"}, {"wait_result", wait}});
                    return;
                }
                pumps.completed();
                finished = true;
                DWORD exit_code = 0;
                if (!GetExitCodeProcess(static_cast<HANDLE>(process.get()), &exit_code))
                {
                    const DWORD code = GetLastError();
                    output.error = win32_error("get_process_exit_code", "GetExitCodeProcess", code);
                }
                else
                    output.exit_code = exit_code;
            }
            catch (...)
            {
                append_error(output.error, current_exception_error("run_process"));
            }
        };
        execute();
        for (auto& error : stream_errors)
        {
            if (error)
                append_error(output.error, std::move(*error));
        }
        for (std::size_t index = 0; index < close_errors.size(); ++index)
        {
            if (close_errors[index] != 0)
                append_error(output.error, win32_error("close_process_handle", "CloseHandle", close_errors[index], {{"resource_index", index}}));
        }
        if (output.error && process_id) output.error->data.push_back({{"process_id", process_id},
            {"process_may_be_running", !finished}});
        return output;
    }
}
