#include "../run_platform.h"
#include "../../error/error.shared_leaf.h"
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <Windows.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdlib>
#include <limits>
#include <memory>
#include <optional>
#include <string_view>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>
namespace tool_runtime::detail::process
{

    inline Error win32_error(std::string_view operation, std::string_view api, DWORD code,
        nlohmann::json&& details = nlohmann::json::object())
    {
        Error error = make_system_error(operation, api, {static_cast<int>(code), std::system_category()}, std::move(details));
        error.data.front()["code"] = code;
        return error;
    }
    struct handle_closer
    {
        DWORD* error_code = nullptr;
        void operator()(void* value) const noexcept
        {
            if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(static_cast<HANDLE>(value)))
                if (error_code) *error_code = GetLastError();
        }
    };
    using unique_handle = std::unique_ptr<void, handle_closer>;
    struct pipe_pair
    {
        unique_handle read{nullptr, handle_closer{}}, write{nullptr, handle_closer{}};
    };

    class stream_pumps final
    {
        std::array<std::thread, 3> threads_;
        std::array<unique_handle, 3> done_;
        std::array<DWORD, 3> close_errors_{};
        std::array<std::optional<Error>, 3>& errors_;
        std::atomic<bool> stopped_{false};
        bool cancel_ = true;
        void cancel(unsigned) noexcept;
        template<class Operation> void start(unsigned i, Operation&& operation)
        {
            threads_[i] = std::thread([this, i, operation = std::forward<Operation>(operation)]() mutable {
                try { operation(); } catch (...) { append_error(errors_[i], current_exception_error("process_stream")); }
                if (!SetEvent(static_cast<HANDLE>(done_[i].get())))
                    append_error(errors_[i], win32_error("process_stream", "SetEvent", GetLastError()));
            });
        }
    public:
        explicit stream_pumps(std::array<std::optional<Error>, 3>& errors);
        ~stream_pumps();
        void start(unique_handle&& input, unique_handle&& output, unique_handle&& error,
            const std::string& stdin_data, result& result, std::size_t max_output_bytes);
        void completed() noexcept { cancel_ = false; }
    };

    namespace
    {
        void read_all(const std::atomic<bool>& stopped, unique_handle handle, std::string& output, std::optional<Error>& error,
            std::string_view stream, std::size_t max_output_bytes, bool& truncated)
        {
            try
            {
                std::array<char, 8192> buffer{};
                while (!stopped)
                {
                    DWORD read = 0;
                    if (!ReadFile(static_cast<HANDLE>(handle.get()), buffer.data(),
                            static_cast<DWORD>(buffer.size()), &read, nullptr))
                    {
                        const DWORD code = GetLastError();
                        if (code != ERROR_BROKEN_PIPE)
                            error = win32_error("read_process_output", "ReadFile", code,
                                {{"stream", stream}, {"bytes_read", output.size()}});
                        return;
                    }
                    if (read == 0)
                        return;
                    output.append(buffer.data(), read);
                    if (max_output_bytes != 0 && output.size() > max_output_bytes)
                    {
                        output.erase(0, output.size() - max_output_bytes);
                        truncated = true;
                    }
                }
            }
            catch (...)
            {
                error = current_exception_error("read_process_output");
            }
        }

        void write_all(const std::atomic<bool>& stopped, unique_handle handle, const std::string& input, std::optional<Error>& error)
        {
            try
            {
                std::size_t offset = 0;
                while (!stopped && offset < input.size())
                {
                    const DWORD remaining = static_cast<DWORD>((std::min)(
                        input.size() - offset, static_cast<std::size_t>((std::numeric_limits<DWORD>::max)())));
                    DWORD written = 0;
                    if (!WriteFile(static_cast<HANDLE>(handle.get()), input.data() + offset,
                            remaining, &written, nullptr))
                    {
                        const DWORD code = GetLastError();
                        error = win32_error("write_process_input", "WriteFile", code, {{"bytes_written", offset}});
                        return;
                    }
                    if (written == 0)
                    {
                        error = make_error("write_process_input", "io_error", "WriteFile made no progress",
                            {{"api", "WriteFile"}, {"bytes_written", offset}, {"bytes_remaining", remaining}});
                        return;
                    }
                    offset += written;
                }
            }
            catch (...)
            {
                error = current_exception_error("write_process_input");
            }
        }

    }
    stream_pumps::stream_pumps(std::array<std::optional<Error>, 3>& errors) : errors_(errors)
    {
        for (unsigned i = 0; i < done_.size(); ++i) {
            done_[i] = unique_handle(CreateEventW(nullptr, TRUE, FALSE, nullptr), handle_closer{&close_errors_[i]});
            if (!done_[i]) throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), "CreateEventW(process stream)");
        }
    }
    void stream_pumps::start(unique_handle&& input, unique_handle&& output, unique_handle&& error,
        const std::string& stdin_data, result& result, std::size_t limit)
    {
        start(0, [this, pipe = std::move(input), &stdin_data]() mutable {
            write_all(stopped_, std::move(pipe), stdin_data, errors_[0]);
        });
        start(1, [this, pipe = std::move(output), &result, limit]() mutable {
            read_all(stopped_, std::move(pipe), result.stdout_text, errors_[1], "stdout", limit, result.stdout_truncated);
        });
        start(2, [this, pipe = std::move(error), &result, limit]() mutable {
            read_all(stopped_, std::move(pipe), result.stderr_text, errors_[2], "stderr", limit, result.stderr_truncated);
        });
    }
    void stream_pumps::cancel(unsigned i) noexcept
    {
        if (!threads_[i].joinable()) return;
        try {
            for (;;) {
                const auto waited = WaitForSingleObject(static_cast<HANDLE>(done_[i].get()), 0);
                if (waited == WAIT_OBJECT_0) break;
                if (waited == WAIT_FAILED) { append_error(errors_[i], win32_error("cancel_process_io", "WaitForSingleObject", GetLastError())); break; }
                BOOL pending = FALSE;
                if (!GetThreadIOPendingFlag(threads_[i].native_handle(), &pending)) {
                    append_error(errors_[i], win32_error("cancel_process_io", "GetThreadIOPendingFlag", GetLastError())); break;
                }
                if (pending) {
                    if (!CancelSynchronousIo(threads_[i].native_handle())) {
                        const auto code = GetLastError();
                        if (code != ERROR_NOT_FOUND) append_error(errors_[i], win32_error("cancel_process_io", "CancelSynchronousIo", code));
                    }
                    break;
                }
                const auto finished = WaitForSingleObject(static_cast<HANDLE>(done_[i].get()), 1);
                if (finished == WAIT_OBJECT_0) break;
                if (finished == WAIT_FAILED) { append_error(errors_[i], win32_error("cancel_process_io", "WaitForSingleObject", GetLastError())); break; }
            }
        } catch (...) { append_error(errors_[i], current_exception_error("cancel_process_io")); }
    }
    stream_pumps::~stream_pumps()
    {
        if (cancel_) { stopped_ = true; for (unsigned i = 0; i < threads_.size(); ++i) cancel(i); }
        for (auto& thread : threads_) if (thread.joinable()) thread.join();
        for (unsigned i = 0; i < done_.size(); ++i) {
            done_[i].reset();
            if (close_errors_[i]) append_error(errors_[i], win32_error("close_process_io", "CloseHandle", close_errors_[i]));
        }
    }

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
