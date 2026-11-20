#include "transport_connect.h"
namespace message_hub::detail::windows
{
Result<std::shared_ptr<Transport>> transport_connect(const std::string& endpoint)
{
    auto wide = std::wstring(endpoint.begin(), endpoint.end());
    // Windows does not queue CreateFileW callers while every named-pipe
    // instance is occupied. The server installs its next listening instance
    // after accepting the previous one, so simultaneous clients must take
    // part in the OS pipe-availability handshake.
    //
    // This is one bounded connect operation, not a service-level reconnect,
    // replay or retry of a failed Hub request. Non-PIPE_BUSY errors fail fast.
    constexpr ULONGLONG connect_wait_ms = 5000;
    const ULONGLONG deadline = GetTickCount64() + connect_wait_ms;
    for (;;)
    {
        HANDLE fd = CreateFileW(wide.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED, nullptr);
        if (is_valid_pipe(fd))
            return Result<std::shared_ptr<Transport>>::success(std::make_shared<Transport>(fd));
        const DWORD code = GetLastError();
        if (code != ERROR_PIPE_BUSY)
            return Result<std::shared_ptr<Transport>>::failure(
                system_failure("connect", "CreateFileW", code));
        const ULONGLONG now = GetTickCount64();
        if (now >= deadline)
            return Result<std::shared_ptr<Transport>>::failure(
                system_failure("connect", "CreateFileW", code));
        const auto remaining = static_cast<DWORD>(deadline - now);
        if (!WaitNamedPipeW(wide.c_str(), remaining))
            return Result<std::shared_ptr<Transport>>::failure(
                system_failure("connect", "WaitNamedPipeW", GetLastError()));
        // Another waiting client can acquire that instance first. Continue
        // this same OS connect handshake within the original deadline.
    }
}
} // namespace message_hub::detail::windows
