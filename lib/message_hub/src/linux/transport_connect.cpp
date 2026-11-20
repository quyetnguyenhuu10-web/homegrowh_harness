#include "transport_connect.h"
#include <cerrno>
#include <cstring>
#include <sys/un.h>
namespace message_hub::detail::linux_transport
{
Result<std::shared_ptr<Transport>> transport_connect(const std::string& endpoint)
{
    if (endpoint.empty() || endpoint[0] != '/' || endpoint.size() >= sizeof(sockaddr_un::sun_path))
        return Result<std::shared_ptr<Transport>>::failure(
            failure("connect", "invalid_argument", "Invalid Unix socket path"));
    int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return Result<std::shared_ptr<Transport>>::failure(system_failure("connect", "socket", errno));
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    std::strncpy(addr.sun_path, endpoint.c_str(), sizeof(addr.sun_path) - 1);
    if (::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0)
    {
        auto error = system_failure("connect", "connect", errno);
        ::close(fd);
        return Result<std::shared_ptr<Transport>>::failure(std::move(error));
    }
    return Result<std::shared_ptr<Transport>>::success(std::make_shared<Transport>(fd));
}
} // namespace message_hub::detail::linux_transport
