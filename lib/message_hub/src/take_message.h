#pragma once
#include "hub_state.shared_leaf.h"
namespace message_hub::detail {
std::shared_ptr<Pending> take_message(HubState& state, std::size_t worker);
}
