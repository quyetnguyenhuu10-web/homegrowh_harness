#include "unrestricted_runtime.h"

#include <Windows.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace tool_dispatcher::native
{
    namespace
    {
        struct Handle final
        {
            HANDLE value = nullptr;
            Handle() = default;
            explicit Handle(HANDLE handle) : value(handle) {}
            ~Handle() { reset(); }
            Handle(const Handle&) = delete;
            Handle& operator=(const Handle&) = delete;
            void reset(HANDLE handle = nullptr)
            {
                if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
                value = handle;
            }
            explicit operator bool() const { return value && value != INVALID_HANDLE_VALUE; }
        };

        struct HandleList final
        {
            std::vector<std::byte> bytes;
            LPPROC_THREAD_ATTRIBUTE_LIST attributes = nullptr;
            ~HandleList()
            {
                if (attributes) DeleteProcThreadAttributeList(attributes);
            }
            HandleList(const HandleList&) = delete;
            HandleList& operator=(const HandleList&) = delete;
            HandleList() = default;
            bool initialize(const std::array<HANDLE, 3>& handles)
            {
                SIZE_T size = 0;
                (void)InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
                bytes.resize(size);
                attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
                if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size))
                {
                    attributes = nullptr;
                    return false;
                }
                return UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    const_cast<HANDLE*>(handles.data()), sizeof(HANDLE) * handles.size(), nullptr, nullptr) != FALSE;
            }
        };

        account_sandbox::Error native_error(std::string operation, DWORD code)
        {
            return {"tool_dispatcher", std::move(operation), "system_error",
                "Unrestricted Computer Use tool runtime process failed",
                {{{"code", code}, {"category", "win32"}}}, {}};
        }

        std::wstring quote(std::wstring_view value)
        {
            std::wstring output = L"\"";
            std::size_t backslashes = 0;
            for (const wchar_t character : value)
            {
                if (character == L'\\') { ++backslashes; continue; }
                if (character == L'"')
                {
                    output.append(backslashes * 2 + 1, L'\\');
                    output.push_back(character);
                }
                else
                {
                    output.append(backslashes, L'\\');
                    output.push_back(character);
                }
                backslashes = 0;
            }
            output.append(backslashes * 2, L'\\');
            return output + L'"';
        }

        bool pipe(Handle& read, Handle& write, DWORD parent_end)
        {
            SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
            HANDLE r = nullptr;
            HANDLE w = nullptr;
            if (!CreatePipe(&r, &w, &attributes, 0)) return false;
            read.reset(r);
            write.reset(w);
            return SetHandleInformation(parent_end == 0 ? read.value : write.value,
                HANDLE_FLAG_INHERIT, 0) != FALSE;
        }

        void terminate(HANDLE job)
        {
            if (job) (void)TerminateJobObject(job, ERROR_CANCELLED);
        }

        // One nonblocking pipe drain; never hold the worker's input lock while
        // calling a sink. A broken pipe is normal when the child closes stdout.
        bool drain(HANDLE handle, const account_sandbox::output_sink& sink,
            std::string& buffer, std::optional<account_sandbox::Error>& failure)
        {
            DWORD available = 0;
            if (!PeekNamedPipe(handle, nullptr, 0, nullptr, &available, nullptr))
            {
                const auto code = GetLastError();
                if (code != ERROR_BROKEN_PIPE && code != ERROR_PIPE_NOT_CONNECTED)
                    failure = native_error("PeekNamedPipe", code);
                return false;
            }
            if (available == 0) return true;
            std::array<char, 16384> bytes{};
            DWORD count = 0;
            if (!ReadFile(handle, bytes.data(), (std::min)(available, static_cast<DWORD>(bytes.size())),
                    &count, nullptr))
            {
                failure = native_error("ReadFile(tool_runtime output)", GetLastError());
                return false;
            }
            if (count)
            {
                if (sink.write)
                {
                    auto result = sink.write(sink.context, std::string_view(bytes.data(), count));
                    if (!result) { failure = std::move(*result.error); return false; }
                }
                else buffer.append(bytes.data(), count);
            }
            return true;
        }
    }

    account_sandbox::result run_unrestricted_tool_runtime(const account_sandbox::native_request& launch_request)
    {
        account_sandbox::result result;
        Handle input_read, input_write, output_read, output_write, error_read, error_write;
        if (!pipe(input_read, input_write, 1) || !pipe(output_read, output_write, 0)
            || !pipe(error_read, error_write, 0))
        {
            result.error = native_error("CreatePipe(tool_runtime)", GetLastError());
            return result;
        }

        Handle job(CreateJobObjectW(nullptr, nullptr));
        if (!job) { result.error = native_error("CreateJobObjectW", GetLastError()); return result; }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        {
            result.error = native_error("SetInformationJobObject", GetLastError());
            return result;
        }

        std::wstring command = quote(launch_request.executable.wstring());
        for (const auto& argument : launch_request.arguments) command += L" " + quote(argument);
        HandleList allowed_handles;
        if (!allowed_handles.initialize({input_read.value, output_write.value, error_write.value}))
        {
            result.error = native_error("UpdateProcThreadAttribute(handle_list)", GetLastError());
            return result;
        }
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = input_read.value;
        startup.StartupInfo.hStdOutput = output_write.value;
        startup.StartupInfo.hStdError = error_write.value;
        startup.lpAttributeList = allowed_handles.attributes;
        PROCESS_INFORMATION info{};
        const auto directory = launch_request.working_directory.empty() ? launch_request.workspace : launch_request.working_directory;
        if (!CreateProcessW(launch_request.executable.c_str(), command.data(), nullptr, nullptr, TRUE,
                CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr,
                directory.empty() ? nullptr : directory.c_str(), &startup.StartupInfo, &info))
        {
            result.error = native_error("CreateProcessW(unrestricted tool_runtime)", GetLastError());
            return result;
        }
        Handle process(info.hProcess), thread(info.hThread);
        result.started = true;
        input_read.reset(); output_write.reset(); error_write.reset();
        if (!AssignProcessToJobObject(job.value, process.value))
        {
            result.error = native_error("AssignProcessToJobObject", GetLastError());
            (void)TerminateProcess(process.value, ERROR_CANCELLED);
            return result;
        }
        if (ResumeThread(thread.value) == static_cast<DWORD>(-1))
        {
            result.error = native_error("ResumeThread", GetLastError());
            terminate(job.value);
            return result;
        }
        thread.reset();

        std::stop_source writer_stop;
        std::stop_callback stop_process(launch_request.stop_token, [&]
        {
            writer_stop.request_stop();
            terminate(job.value);
        });
        std::optional<account_sandbox::Error> writer_error;
        std::jthread writer([&](std::stop_token)
        {
            try
            {
                const auto write_bytes = [&](std::string_view payload) -> bool
                {
                    while (!payload.empty() && !writer_stop.stop_requested())
                    {
                        DWORD count = 0;
                        const auto part = static_cast<DWORD>((std::min)(payload.size(), std::size_t{16384}));
                        if (!WriteFile(input_write.value, payload.data(), part, &count, nullptr))
                        {
                            writer_error = native_error("WriteFile(tool_runtime stdin)", GetLastError());
                            return false;
                        }
                        if (count == 0) return false;
                        payload.remove_prefix(count);
                    }
                    return !writer_stop.stop_requested();
                };
                if (!write_bytes(launch_request.stdin_data)) { terminate(job.value); return; }
                if (launch_request.stdin_source.read)
                {
                    while (!writer_stop.stop_requested())
                    {
                        auto packet = launch_request.stdin_source.read(launch_request.stdin_source.context, writer_stop.get_token());
                        if (!packet)
                        {
                            writer_error = std::move(*packet.error);
                            terminate(job.value);
                            break;
                        }
                        if (!packet.value->has_value()) break;
                        if (!write_bytes(**packet.value)) { terminate(job.value); break; }
                    }
                }
            }
            catch (...)
            {
                writer_error = account_sandbox::Error{"tool_dispatcher", "unrestricted_stdin",
                    "dependency_error", "Writing Computer Use tool input threw an exception", {}, {}};
                terminate(job.value);
            }
            input_write.reset();
        });

        bool output_open = true, error_open = true;
        std::optional<account_sandbox::Error> drain_error;
        bool exited = false;
        while (!launch_request.stop_token.stop_requested())
        {
            if (output_open) output_open = drain(output_read.value, launch_request.stdout_sink, result.stdout_text, drain_error);
            if (drain_error) break;
            if (error_open) error_open = drain(error_read.value, launch_request.stderr_sink, result.stderr_text, drain_error);
            if (drain_error) break;
            const DWORD wait = WaitForSingleObject(process.value, 15);
            if (wait == WAIT_FAILED) { drain_error = native_error("WaitForSingleObject", GetLastError()); break; }
            if (wait == WAIT_OBJECT_0) { exited = true; break; }
        }
        if (!exited) terminate(job.value);
        // A child may have exited while buffered stdout is still in its pipe.
        // Drain everything already available, but never await descendants that
        // inherited a write handle after the owner has exited.
        if (exited)
        {
            for (unsigned i = 0; i < 128 && (output_open || error_open); ++i)
            {
                DWORD stdout_available = 0, stderr_available = 0;
                if (output_open) output_open = drain(output_read.value, launch_request.stdout_sink, result.stdout_text, drain_error);
                if (error_open) error_open = drain(error_read.value, launch_request.stderr_sink, result.stderr_text, drain_error);
                if (drain_error) break;
                if (output_open && !PeekNamedPipe(output_read.value, nullptr, 0, nullptr, &stdout_available, nullptr)) output_open = false;
                if (error_open && !PeekNamedPipe(error_read.value, nullptr, 0, nullptr, &stderr_available, nullptr)) error_open = false;
                if (!stdout_available && !stderr_available) break;
            }
            // Close pipes inherited by child descendants before joining a
            // possibly blocked stdin writer. This is our own dedicated job.
            terminate(job.value);
        }
        writer_stop.request_stop();
        if (writer.joinable()) writer.join();
        input_write.reset();

        DWORD exit_code = 0;
        if (!GetExitCodeProcess(process.value, &exit_code))
            result.error = native_error("GetExitCodeProcess", GetLastError());
        else result.exit_code = exit_code;
        if (!result.error && launch_request.stop_token.stop_requested())
            result.error = account_sandbox::Error{"tool_dispatcher", "unrestricted_tool_runtime", "cancelled",
                "Tool runtime cancelled", {}, {}};
        else if (!result.error && writer_error) result.error = std::move(writer_error);
        else if (!result.error && drain_error) result.error = std::move(drain_error);
        // The job's kill-on-close applies even after the main child exits;
        // no Computer Use descendant can outlive the Session's worker owner.
        return result;
    }
}
