#pragma once
#include "error.shared_leaf.h"
namespace message_hub::detail {
Status validate_address(const std::string& address);
}
