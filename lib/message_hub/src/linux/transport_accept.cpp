#include "transport_accept.h"
#include <cerrno>
namespace message_hub::detail::linux_transport
{
Result<std::shared_ptr<Transport>> transport_accept(Listener& listener)
{
    int fd = ::accept(listener.native, nullptr, nullptr);
    if (fd < 0)
        return Result<std::shared_ptr<Transport>>::failure(system_failure("accept", "accept", errno));
    return Result<std::shared_ptr<Transport>>::success(std::make_shared<Transport>(fd));
}
} // namespace message_hub::detail::linux_transport
