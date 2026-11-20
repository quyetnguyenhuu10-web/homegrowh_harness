#include "transport_interrupt.h"
#include <cerrno>
namespace message_hub::detail::linux_transport
{
Status transport_interrupt(std::thread&, Native native)
{
    if (!is_valid_socket(native))
        return Status::success(true);
    if (::shutdown(native, SHUT_RDWR) != 0 && errno != ENOTCONN && errno != EINVAL)
        return Status::failure(system_failure("interrupt", "shutdown", errno));
    return Status::success(true);
}
} // namespace message_hub::detail::linux_transport
