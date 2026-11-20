#include "transport_accept.h"
namespace message_hub::detail::windows
{
Result<std::shared_ptr<Transport>> transport_accept(Listener& listener)
{
    auto current = listener.native.load();
    HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!event)
        return Result<std::shared_ptr<Transport>>::failure(
            system_failure("accept", "CreateEventW", GetLastError()));
    OVERLAPPED overlapped{};
    overlapped.hEvent = event;
    BOOL connected = ConnectNamedPipe(current, &overlapped);
    if (!connected)
    {
        auto code = GetLastError();
        if (code == ERROR_IO_PENDING)
        {
            DWORD transferred = 0;
            connected = GetOverlappedResult(current, &overlapped, &transferred, TRUE);
            if (!connected)
                code = GetLastError();
        }
        else if (code == ERROR_PIPE_CONNECTED)
        {
            connected = TRUE;
        }
        if (!connected)
        {
            CloseHandle(event);
            return Result<std::shared_ptr<Transport>>::failure(
                system_failure("accept", "ConnectNamedPipe", code));
        }
    }
    CloseHandle(event);
    // Prepare the next instance before returning the accepted connection.
    auto wide = std::wstring(listener.endpoint.begin(), listener.endpoint.end());
    HANDLE next = CreateNamedPipeW(wide.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
                                   PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES,
                                   65536, 65536, 0, nullptr);
    if (!is_valid_pipe(next))
    {
        auto error = system_failure("accept", "CreateNamedPipeW", GetLastError());
        DisconnectNamedPipe(current);
        return Result<std::shared_ptr<Transport>>::failure(std::move(error));
    }
    listener.native = next;
    return Result<std::shared_ptr<Transport>>::success(std::make_shared<Transport>(current));
}
} // namespace message_hub::detail::windows
