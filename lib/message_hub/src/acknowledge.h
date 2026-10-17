#pragma once
#include "hub_state.shared_leaf.h"
#include "error.shared_leaf.h"
namespace message_hub::detail {
Result<std::optional<Receipt>> acknowledge(HubState& state, const std::shared_ptr<Transport>& sender, const std::string& id);
}
