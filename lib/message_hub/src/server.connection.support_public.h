#pragma once
#include "hub_state.shared_leaf.h"
namespace message_hub::detail {
void serve_connection(HubState& state, const std::shared_ptr<Transport>& connection);
}
