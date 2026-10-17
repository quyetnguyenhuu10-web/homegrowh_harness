#pragma once
#include "hub_state.shared_leaf.h"
namespace message_hub::detail {
std::vector<Receipt> expire_messages(HubState& state, std::size_t worker);
}
