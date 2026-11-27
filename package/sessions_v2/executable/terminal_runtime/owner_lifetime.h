#pragma once
#include <Windows.h>
#include <functional>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <utility>

namespace terminal_owner_lifetime
{
// Pin the actual local pipe server process. An OS HANDLE cannot be rebound by
// PID reuse. No model-supplied PID, polling, recovery, or unrelated termination.
class Watch final
{
    struct Handle
    {
        HANDLE value = nullptr;
        ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
    } process_, stop_;
    std::thread worker_;
    static void check(bool ok, const char* api)
    {
        if (!ok) throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), api);
    }
  public:
    Watch(const std::string& endpoint, std::function<void(DWORD)> on_exit)
    {
        if (!endpoint.starts_with(R"(\\.\pipe\)") || endpoint.size() <= 9 ||
            endpoint.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-", 9) != std::string::npos)
            throw std::invalid_argument("Terminal owner must be a local named pipe");
        const std::wstring pipe(endpoint.begin(), endpoint.end());
        Handle connection;
        const auto deadline = GetTickCount64() + 5000;
        for (;;)
        {
            connection.value = CreateFileW(pipe.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                                            OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
            if (connection.value != INVALID_HANDLE_VALUE) break;
            const auto code = GetLastError();
            const auto now = GetTickCount64();
            if (code != ERROR_PIPE_BUSY || now >= deadline)
                throw std::system_error(static_cast<int>(code), std::system_category(), "CreateFileW(terminal owner)");
            // One bounded OS pipe-availability handshake, not reconnect policy.
            check(WaitNamedPipeW(pipe.c_str(), static_cast<DWORD>(deadline - now)) != FALSE,
                  "WaitNamedPipeW(terminal owner)");
        }
        ULONG pid = 0;
        check(GetNamedPipeServerProcessId(connection.value, &pid) != FALSE, "GetNamedPipeServerProcessId");
        process_.value = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        check(process_.value != nullptr, "OpenProcess(terminal owner)");
        ULONG confirmed = 0;
        check(GetNamedPipeServerProcessId(connection.value, &confirmed) != FALSE, "GetNamedPipeServerProcessId(confirm)");
        if (confirmed != pid || WaitForSingleObject(process_.value, 0) != WAIT_TIMEOUT)
            throw std::runtime_error("Terminal owner exited during binding");
        stop_.value = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        check(stop_.value != nullptr, "CreateEventW(terminal owner)");
        worker_ = std::thread([this, on_exit = std::move(on_exit)] {
            const HANDLE waits[]{stop_.value, process_.value};
            const auto result = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
            if (result != WAIT_OBJECT_0)
                on_exit(result == WAIT_FAILED ? GetLastError() : ERROR_SUCCESS);
        });
    }
    Watch(const Watch&) = delete;
    Watch& operator=(const Watch&) = delete;
    ~Watch()
    {
        SetEvent(stop_.value);
        if (worker_.joinable()) worker_.join();
    }
};
}
