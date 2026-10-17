#pragma once
#include "hub_state.shared_leaf.h"
namespace message_hub::detail {
void deliver_worker(HubState& state, std::size_t worker);
}
