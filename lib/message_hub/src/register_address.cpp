#include "register_address.h"
namespace message_hub::detail {
Result<std::string> register_address(HubState& state, const std::shared_ptr<Transport>& conn, const std::string& address) {
    std::lock_guard guard(state.mutex);
    if (state.addresses.contains(address))
        return Result<std::string>::failure(failure("register", "address_in_use", "Address has an active owner", {{{"address", address}}}));
    if (!state.running)
        return Result<std::string>::failure(failure("register", "closed", "Server is closed"));
    auto id = "handle-" + std::to_string(state.next_handle++);
    // Stable worker assignment for each address, no shared mutable ownership.
    std::size_t worker = std::hash<std::string>{}(address) % state.workers.size();
    state.addresses.emplace(address, Registration{address, id, conn, worker, {}, false});
    return Result<std::string>::success(std::move(id));
}
}
