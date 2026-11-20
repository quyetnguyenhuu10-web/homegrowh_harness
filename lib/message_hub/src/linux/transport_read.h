#pragma once
#include "transport_handle.shared_leaf.h"
#include "../error.shared_leaf.h"
#include "../wire_frame.shared_leaf.h"
namespace message_hub::detail::linux_transport
{
Result<Frame> transport_read(Transport& connection);
}
