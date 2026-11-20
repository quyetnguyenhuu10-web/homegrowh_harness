#pragma once
#include "transport_handle.shared_leaf.h"
#include "../error.shared_leaf.h"
namespace message_hub::detail::windows
{
Result<std::shared_ptr<Transport>> transport_connect(const std::string& endpoint);
}
