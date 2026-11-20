#pragma once
#include "transport_handle.shared_leaf.h"
#include "../error.shared_leaf.h"
#include <thread>
namespace message_hub::detail::linux_transport
{
// Stops an outstanding blocking accept/read on the specified native resource.
Status transport_interrupt(std::thread& thread, Native native);
} // namespace message_hub::detail::linux_transport
