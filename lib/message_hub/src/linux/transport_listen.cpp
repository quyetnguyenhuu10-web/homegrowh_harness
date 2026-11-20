#include "transport_listen.h"
#include <cerrno>
#include <cstring>
#include <sys/un.h>
namespace message_hub::detail::linux_transport
{
Result<std::shared_ptr<Listener>> transport_listen(const std::string& endpoint)
{
    if (endpoint.empty() || endpoint[0] != '/' || endpoint.size() >= sizeof(sockaddr_un::sun_path))
        return Result<std::shared_ptr<Listener>>::failure(
            failure("start", "invalid_argument", "endpoint must be an absolute Unix socket path"));
    int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return Result<std::shared_ptr<Listener>>::failure(system_failure("start", "socket", errno));
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    std::strncpy(addr.sun_path, endpoint.c_str(), sizeof(addr.sun_path) - 1);
    if (::bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0)
    {
        auto error = system_failure("start", "bind", errno);
        ::close(fd);
        return Result<std::shared_ptr<Listener>>::failure(std::move(error));
    }
    if (::listen(fd, 64) != 0)
    {
        auto error = system_failure("start", "listen", errno);
        ::close(fd);
        ::unlink(endpoint.c_str());
        return Result<std::shared_ptr<Listener>>::failure(std::move(error));
    }
    return Result<std::shared_ptr<Listener>>::success(std::make_shared<Listener>(fd, endpoint));
}
} // namespace message_hub::detail::linux_transport
