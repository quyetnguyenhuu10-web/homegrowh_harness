#pragma once
#include "hub_state.shared_leaf.h"
namespace message_hub::detail {
std::optional<Receipt> finish_send(HubState& state, const std::shared_ptr<Pending>& pending, bool written);
}
