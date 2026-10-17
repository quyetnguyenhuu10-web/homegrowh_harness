#pragma once
#include "hub_state.shared_leaf.h"
#include "error.shared_leaf.h"
namespace message_hub::detail {
Result<std::string> register_address(HubState& state, const std::shared_ptr<Transport>& connection, const std::string& address);
}
