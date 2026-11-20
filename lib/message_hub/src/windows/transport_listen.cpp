#include "transport_listen.h"
namespace message_hub::detail::windows
{
Result<std::shared_ptr<Listener>> transport_listen(const std::string& endpoint)
{
    if (endpoint.rfind(R"(\\.\pipe\)", 0) != 0)
    {
        return Result<std::shared_ptr<Listener>>::failure(
            failure("start", "invalid_argument", "endpoint must be a full Windows pipe path"));
    }
    // FILE_FLAG_FIRST_PIPE_INSTANCE prevents accidentally joining another server.
    auto wide = std::wstring(endpoint.begin(), endpoint.end());
    HANDLE h = CreateNamedPipeW(
        wide.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, nullptr);
    if (!is_valid_pipe(h))
        return Result<std::shared_ptr<Listener>>::failure(
            system_failure("start", "CreateNamedPipeW", GetLastError()));
    return Result<std::shared_ptr<Listener>>::success(std::make_shared<Listener>(h, endpoint));
}
} // namespace message_hub::detail::windows
