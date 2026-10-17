#pragma once
#include "hub_state.shared_leaf.h"
#include "error.shared_leaf.h"
namespace message_hub::detail {
Result<std::vector<Receipt>> remove_addresses(HubState& state, const std::shared_ptr<Transport>& conn,
                                             const std::optional<std::string>& handle);
}
